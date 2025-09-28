import { VoiceChatManager } from './voice-chat.js';

const startVoiceBtn = document.getElementById('start-voice-btn');
const vcStatus = document.getElementById('vc-status');

async function initializeWebsim() {
    vcStatus.textContent = 'Connecting to room...';
    try {
        // WebsimSocket is available globally
        if (typeof WebsimSocket === 'undefined') {
            throw new Error("WebsimSocket library is not available.");
        }
        
        const room = new WebsimSocket();
        await room.initialize();
        
        console.log("Websim initialized. Client ID:", room.clientId);
        vcStatus.textContent = 'Connected. Click Start Voice Chat.';
        
        const vcManager = new VoiceChatManager(room);
        
        startVoiceBtn.addEventListener('click', () => {
            vcManager.startVoice();
            startVoiceBtn.disabled = true;
        }, { once: true }); // Only allow starting once

    } catch (error) {
        console.error("Failed to initialize Websim or Voice Chat:", error);
        vcStatus.textContent = `Connection Error: ${error.message}`;
    }
}

initializeWebsim();

