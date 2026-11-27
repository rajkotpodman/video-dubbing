import { WebContents } from 'electron';
import { logMessage } from './storeManager';

type MessageType = {
  type?: 'info' | 'error' | 'warning';
  message: string;
};

// Unified message sending function
export function sendMessage(
  sender: WebContents,
  message: string | MessageType,
) {
  let messageObj: MessageType;

  if (typeof message === 'string') {
    messageObj = {
      type: message.toLowerCase().includes('error') ? 'error' : 'info',
      message,
    };
  } else {
    messageObj = message;
  }

  // Log to the logging system
  logMessage(messageObj.message, messageObj.type);

  // Send to the renderer process
  sender.send('message', messageObj.message);
}

// Used to replace the legacy event.sender.send('message', error)
export function createMessageSender(sender: WebContents) {
  return {
    send: (channel: string, message: string | MessageType) => {
      if (channel === 'message') {
        sendMessage(sender, message);
      } else {
        sender.send(channel, message);
      }
    },
  };
}
