const WEBRTC_CONFIG = {
    // Using Google's public STUN server for ICE candidate discovery
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
};

// Custom event types for signaling
const SIGNAL_TYPE = {
    OFFER: 'VC_OFFER',
    ANSWER: 'VC_ANSWER',
    CANDIDATE: 'VC_CANDIDATE'
};

export class VoiceChatManager {
    // VAD Configuration
    VAD_THRESHOLD = 20; // Volume threshold (0-255, average frequency data)
    VAD_INTERVAL = 50;  // Check volume every 50ms
    SILENCE_DELAY = 500; // ms to wait before declaring silence (debounce)

    // VAD State
    audioContext = null;
    analyser = null;
    dataArray = null;
    speakingTimeout = null;
    isLocallySpeaking = false;
    vadMonitorId = null; 

    /**
     * @param {WebsimSocket} room 
     */
    constructor(room) {
        this.room = room;
        // Map to store peer connection state: clientId -> { pc: RTCPeerConnection, audio: HTMLAudioElement }
        this.peers = new Map(); 
        this.localStream = null;
        this.isVoiceEnabled = false;
        this.peerListElement = document.getElementById('peer-list'); // Get element reference

        // Setup listeners for peer presence changes and incoming signaling messages
        this.room.subscribePresence(this.handlePresenceUpdate.bind(this));
        
        // Websim uses a single `onmessage` handler for custom events. We wrap it to allow other modules/logic to also listen.
        const originalOnMessage = this.room.onmessage;
        this.room.onmessage = (event) => {
            this.handleSignalingMessage(event);
            if (originalOnMessage) {
                originalOnMessage(event);
            }
        };
    }

    async startVoice() {
        if (this.isVoiceEnabled || !this.room) return;

        try {
            // Request microphone access
            this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
            this.isVoiceEnabled = true;
            console.log("Microphone access granted.");
            
            // Setup VAD monitor
            this.setupVAD();
            this.monitorVAD(); // Start monitoring

            this.updateStatus('Voice Active (Waiting for Peers)');
            this.renderPeerList(); // Update status indicator after voice is enabled

            // Initiate connections with existing peers
            this.connectToExistingPeers();

        } catch (error) {
            console.error("Error accessing microphone:", error);
            this.updateStatus('Voice Error (Microphone access denied or failed)');
        }
    }

    updateStatus(message) {
        const statusElement = document.getElementById('vc-status');
        if (statusElement) {
            statusElement.textContent = message;
        }
    }

    // --- Peer Management ---

    handlePresenceUpdate(currentPresence) {
        // 1. Always render the list of peers who are in the room
        this.renderPeerList();

        if (!this.isVoiceEnabled) return;

        const peerIds = Object.keys(this.room.peers).filter(id => id !== this.room.clientId);
        const existingPeerIds = Array.from(this.peers.keys());
        
        // 1. Check for newly joined peers
        for (const peerId of peerIds) {
            if (!this.peers.has(peerId)) {
                console.log(`New peer detected: ${peerId}`);
                
                // Use lexicographical comparison to determine initiator (to prevent duplicate offers)
                const isInitiator = this.room.clientId < peerId;
                this.createPeerConnection(peerId, isInitiator);
            }
        }
        
        // 2. Check for departed peers
        for (const existingId of existingPeerIds) {
            if (!peerIds.includes(existingId)) {
                this.closePeerConnection(existingId);
            }
        }
    }

    connectToExistingPeers() {
        const peerIds = Object.keys(this.room.peers).filter(id => id !== this.room.clientId);
        
        for (const peerId of peerIds) {
            // Determine initiator role based on ID comparison
            const isInitiator = this.room.clientId < peerId;
            this.createPeerConnection(peerId, isInitiator);
        }
    }

    // --- WebRTC Core Functions ---

    createPeerConnection(peerId, isInitiator = false) {
        if (this.peers.has(peerId)) {
            return;
        }

        console.log(`Creating RTCPeerConnection for ${peerId}. Initiator: ${isInitiator}`);
        const pc = new RTCPeerConnection(WEBRTC_CONFIG);

        // 1. Add local audio tracks
        if (this.localStream) {
            this.localStream.getTracks().forEach(track => {
                // Ensure track is not already added (safe operation if called repeatedly)
                if (track.kind === 'audio') {
                    pc.addTrack(track, this.localStream);
                }
            });
        }

        // 2. Handle ICE Candidates
        pc.onicecandidate = (event) => {
            if (event.candidate) {
                this.sendSignalingMessage(peerId, SIGNAL_TYPE.CANDIDATE, { 
                    candidate: event.candidate 
                });
            }
        };

        // 3. Handle remote tracks (audio stream)
        const audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.muted = false; 

        document.body.appendChild(audioEl); 

        pc.ontrack = (event) => {
            if (event.track.kind === 'audio' && event.streams && event.streams[0]) {
                audioEl.srcObject = event.streams[0];
                console.log(`Remote audio stream received from ${peerId}`);
            }
        };

        // 4. Handle Negotiation
        pc.onnegotiationneeded = async () => {
            // negotiationneeded is triggered when tracks are added or if a remote peer requests renegotiation.
            if (isInitiator) {
                 try {
                    console.log(`Negotiation needed for ${peerId}. Creating Offer.`);
                    const offer = await pc.createOffer();
                    await pc.setLocalDescription(offer);
                    this.sendSignalingMessage(peerId, SIGNAL_TYPE.OFFER, {
                        sdp: pc.localDescription
                    });
                } catch (e) {
                    console.error('Error creating offer:', e);
                }
            }
        };

        this.peers.set(peerId, { pc, audio: audioEl });
        this.renderPeerList(); // Update rendering state
    }

    closePeerConnection(peerId) {
        const peerEntry = this.peers.get(peerId);
        if (peerEntry) {
            console.log(`Closing connection to ${peerId}`);
            peerEntry.pc.close();
            peerEntry.audio.remove();
            this.peers.delete(peerId);
            
            const connectedPeers = this.peers.size;
            if (connectedPeers > 0) {
                this.updateStatus(`Voice Active (Talking to ${connectedPeers} peers)`);
            } else {
                this.updateStatus(`Voice Active (Waiting for Peers)`);
            }
            this.renderPeerList(); // Update rendering state
        }
    }
    
    // New method to visualize peers in the room
    renderPeerList() {
        if (!this.peerListElement) return;

        // Clear existing list
        this.peerListElement.innerHTML = '';

        // Get all peers in the room, including self
        const allPeerIds = Object.keys(this.room.peers);
        
        // Sort peers so self is first
        allPeerIds.sort((a, b) => {
            if (a === this.room.clientId) return -1;
            if (b === this.room.clientId) return 1;
            return 0;
        });

        for (const peerId of allPeerIds) {
            const peerInfo = this.room.peers[peerId];
            const peerPresence = this.room.presence[peerId] || {}; // Get presence for VAD status
            
            // Determine connection status
            // 1. It's the local client AND voice is enabled (meaning we are broadcasting)
            // 2. It's a remote peer AND we have an active RTCPeerConnection (this.peers.has(peerId))
            const isSelf = peerId === this.room.clientId;
            const isVoiceConnected = this.isVoiceEnabled && (isSelf || this.peers.has(peerId));
            
            // Check speaking status: locally speaking, or remote presence indicates speaking
            const isSpeaking = isSelf ? this.isLocallySpeaking : !!peerPresence.isSpeaking;
            
            const peerDiv = document.createElement('div');
            
            let statusText = "In Room";
            if (isSpeaking) {
                statusText = isSelf ? "Speaking!" : "Talking...";
            } else if (isVoiceConnected) {
                statusText = isSelf ? "Voice broadcasting" : "Voice connected";
            } else if (this.isVoiceEnabled && !isSelf) {
                // If voice is enabled but we don't have a PC yet, we are attempting to connect
                statusText = "Connecting voice...";
            } else if (isSelf) {
                statusText = "Voice disabled";
            }
            peerDiv.title = `${peerInfo.username} - ${statusText}`;
            
            // Apply speaking class if active
            peerDiv.className = `peer-entry ${isVoiceConnected ? 'connected-voice' : ''} ${isSpeaking ? 'speaking' : ''}`;
            
            const avatarImg = document.createElement('img');
            avatarImg.src = peerInfo.avatarUrl; 
            avatarImg.alt = peerInfo.username;
            
            const nameSpan = document.createElement('span');
            nameSpan.textContent = isSelf ? `(You)` : peerInfo.username;
            
            peerDiv.appendChild(avatarImg);
            peerDiv.appendChild(nameSpan);
            
            this.peerListElement.appendChild(peerDiv);
        }
    }
    
    // --- Voice Activity Detection (VAD) ---

    setupVAD() {
        if (!this.localStream) return;

        if (!this.audioContext) {
            // Note: AudioContext needs to be instantiated after user interaction
            this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
        }

        const source = this.audioContext.createMediaStreamSource(this.localStream);
        this.analyser = this.audioContext.createAnalyser();
        
        // Configuration for AnalyserNode
        this.analyser.fftSize = 256; 
        this.bufferLength = this.analyser.frequencyBinCount; // 128
        this.dataArray = new Uint8Array(this.bufferLength);
        
        source.connect(this.analyser);
    }
    
    monitorVAD() {
        if (!this.analyser || !this.isVoiceEnabled) {
             // If voice is disabled, stop the monitor loop
            if (this.vadMonitorId) {
                clearTimeout(this.vadMonitorId);
                this.vadMonitorId = null;
            }
            return;
        }

        this.analyser.getByteFrequencyData(this.dataArray);

        // Calculate Average Volume 
        let totalVolume = 0;
        for(let i = 0; i < this.bufferLength; i++) {
            totalVolume += this.dataArray[i]; // Value is 0-255
        }
        const averageVolume = totalVolume / this.bufferLength;

        const isSpeakingNow = averageVolume > this.VAD_THRESHOLD;
        
        if (isSpeakingNow) {
            // Voice detected, ensure we are marked as speaking
            if (!this.isLocallySpeaking) {
                 this.setSpeakingStatus(true);
            }
            // If still speaking, cancel the pending silence declaration
            if (this.speakingTimeout) {
                clearTimeout(this.speakingTimeout);
                this.speakingTimeout = null;
            }
        } else {
            // Silence detected, start/continue silence timer if currently speaking
            if (this.isLocallySpeaking && !this.speakingTimeout) {
                this.speakingTimeout = setTimeout(() => {
                    this.setSpeakingStatus(false);
                }, this.SILENCE_DELAY);
            }
        }
        
        // Schedule the next check
        this.vadMonitorId = setTimeout(() => this.monitorVAD(), this.VAD_INTERVAL);
    }
    
    setSpeakingStatus(status) {
        // This function handles the actual local state change and presence broadcast
        if (this.isLocallySpeaking !== status) {
            this.isLocallySpeaking = status;
            
            // Clear any pending timeout when status changes
            if (this.speakingTimeout) {
                clearTimeout(this.speakingTimeout);
                this.speakingTimeout = null;
            }

            // Broadcast status via presence
            this.room.updatePresence({ isSpeaking: status });
            
            // Rerender peer list to reflect local status change immediately
            this.renderPeerList();
        }
    }
    
    // --- Signaling ---

    sendSignalingMessage(targetClientId, type, payload) {
        // Send directed event via Websim
        this.room.send({
            type: type,
            targetId: targetClientId,
            senderId: this.room.clientId,
            payload: payload,
            echo: false 
        });
    }

    handleSignalingMessage(event) {
        const data = event.data;
        
        // Only process messages targeting this client
        if (data.targetId && data.targetId !== this.room.clientId) {
            return;
        }

        const senderId = data.senderId;

        if (![SIGNAL_TYPE.OFFER, SIGNAL_TYPE.ANSWER, SIGNAL_TYPE.CANDIDATE].includes(data.type)) {
            // Ignore non-VC signaling messages
            return;
        }

        // If we receive a signaling message from an unknown peer AND voice is enabled, 
        // we must establish the PC immediately. We are implicitly the receiver (isInitiator=false).
        if (!this.peers.has(senderId)) {
            if (!this.isVoiceEnabled) {
                console.warn(`Ignoring signaling from ${senderId}: Voice chat is not started locally.`);
                return;
            }
            this.createPeerConnection(senderId, false);
        }

        const peerEntry = this.peers.get(senderId);
        if (!peerEntry) {
             console.error(`Missing peer entry for ${senderId}. Signaling failed.`);
             return;
        }

        const pc = peerEntry.pc;

        switch (data.type) {
            case SIGNAL_TYPE.OFFER:
                this.handleOffer(pc, data.payload.sdp, senderId);
                break;
            case SIGNAL_TYPE.ANSWER:
                this.handleAnswer(pc, data.payload.sdp, senderId);
                break;
            case SIGNAL_TYPE.CANDIDATE:
                this.handleCandidate(pc, data.payload.candidate, senderId);
                break;
        }
    }

    async handleOffer(pc, sdp, senderId) {
        console.log(`Received OFFER from ${senderId}`);
        try {
            await pc.setRemoteDescription(new RTCSessionDescription(sdp));
            
            // Add local tracks again just in case they weren't added before negotiation started
            if (this.localStream) {
                 this.localStream.getTracks().forEach(track => {
                    // Check if track is already added to prevent errors
                    const existingSenders = pc.getSenders().map(s => s.track);
                    if (track.kind === 'audio' && !existingSenders.includes(track)) {
                         pc.addTrack(track, this.localStream);
                    }
                });
            }


            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            
            this.sendSignalingMessage(senderId, SIGNAL_TYPE.ANSWER, {
                sdp: pc.localDescription
            });
        } catch (e) {
            console.error(`Error handling offer from ${senderId}:`, e);
        }
    }

    async handleAnswer(pc, sdp, senderId) {
        console.log(`Received ANSWER from ${senderId}`);
        try {
            await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        } catch (e) {
            console.error(`Error handling answer from ${senderId}:`, e);
        }
    }

    async handleCandidate(pc, candidate, senderId) {
        try {
            if (candidate) {
                // Ensure remote description is set before adding candidate
                if (pc.remoteDescription && pc.remoteDescription.sdp) {
                    await pc.addIceCandidate(new RTCIceCandidate(candidate));
                } else {
                     console.warn(`Candidate received before remote description from ${senderId}. Dropping/Ignoring.`);
                }
            }
        } catch (e) {
            console.error(`Error adding ICE candidate from ${senderId}:`, e);
        }
    }
}