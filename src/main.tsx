import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App';
import './styles/global.css';
import { APP_NAME } from './appConfig';
import { ensureAudioDatabaseMigrated } from './db/audioMigration';
import { ensureSettings } from './db/database';
import { SignedOutGate } from './components/SignedOutGate';
import { AuthProvider } from './sync/auth';
import { SyncProvider } from './sync/SyncProvider';

document.title = APP_NAME;

const rootElement = document.getElementById('root')!;

function renderApp(): void {
  createRoot(rootElement).render(
    <StrictMode>
      <AuthProvider>
        <SyncProvider>
          <SignedOutGate>
            <App />
          </SignedOutGate>
        </SyncProvider>
      </AuthProvider>
    </StrictMode>,
  );
}

// One-time move of the reference-audio clips into their own database. The app starts once it is done, so no
// page sees a half-moved library. Progress is plain DOM because the first run can take a while.
async function start(): Promise<void> {
  const status = document.createElement('p');
  status.style.cssText = 'font: 16px system-ui; padding: 24px; color: #555;';
  try {
    await ensureAudioDatabaseMigrated((remaining, total) => {
      if (!status.isConnected) rootElement.appendChild(status);
      status.textContent = `Optimising audio storage… ${total - remaining} of ${total} clips`;
    });
  } catch (error) {
    // Rows move chunk by chunk (written to the new database before leaving the old one), so a failure loses
    // nothing and the next launch continues. Start anyway rather than lock the learner out.
    console.error('Audio database migration failed', error);
  }
  status.remove();
  await ensureSettings().catch(() => undefined);
  renderApp();
}

void start();
