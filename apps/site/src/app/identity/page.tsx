import { CheckLog } from '@/modules/identity/_components/CheckLog'
import { Icon } from '../Icons'
export const metadata = { title: 'Create identity' }

export default function Identity() {
  return (
    <main className="container inner" id="main">
      <p className="eyebrow">
        <Icon name="key" />
        Identity
      </p>
      <h1>Sign your work.</h1>
      <p className="lead">
        Your identity travels with your Scapes. People who know your public ID can check your signature wherever they
        find a copy.
      </p>
      <section className="row">
        <p className="eyebrow">01 / Create your identity</p>
        <div>
          <h2>Start on your device.</h2>
          <p>
            Open the XP SCAPES companion on this computer. Set up your FIDO2 security key and a separate recovery key.
            Confirm with your PIN and a touch when the companion asks.
          </p>
          <p>Keep your PIN and private keys off this website. You can play a Scape without an identity.</p>
          <a className="button green" target="_blank" rel="noopener noreferrer" href="http://127.0.0.1:4190/#identity">
            Open companion <Icon name="launch" size={17} />
          </a>
          <a className="text-link" href="/tools#companion">
            Get the companion <Icon name="next" size={18} />
          </a>
          <details>
            <summary>If the companion doesn’t open</summary>
            <p>
              Start the app first. This link opens the local service at <code>127.0.0.1:4190</code>. If you run the
              service on a different port, use its own window.
            </p>
          </details>
        </div>
      </section>
      <section className="row">
        <p className="eyebrow">02 / Check your ID</p>
        <div>
          <h2>Know what you share.</h2>
          <p>
            Your public ID comes from the first signed entry in your key log. You can check it here before giving it to
            a friend. Your browser reads the file on this device.
          </p>
          <details>
            <summary>Where to find the file</summary>
            <p>
              Look for <code>identity/keylog.json</code> in your XP SCAPES folder. By default, it is in{' '}
              <code>~/.xpscapes</code> on your computer.
            </p>
          </details>
          <CheckLog />
        </div>
      </section>
    </main>
  )
}
