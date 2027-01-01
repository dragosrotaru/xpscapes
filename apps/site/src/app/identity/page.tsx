import { CheckLog } from '@/modules/identity/_components/CheckLog'
import { Icon } from '../Icons'
export const metadata = { title: 'Your creative identity' }

export default function Identity() {
  return (
    <main className="container inner" id="main">
      <p className="eyebrow">
        <Icon name="key" />
        Identity
      </p>
      <h1>Your creative identity — owned by you.</h1>
      <p className="lead">
        No accounts, no passwords, no company holding your keys. Sign your Scapes so people know they’re really yours.
      </p>

      <section className="row">
        <p className="eyebrow">01 / Recommended</p>
        <div>
          <h2>Start with the XP Scapes App.</h2>
          <p>
            The easiest way to create an identity is the XP Scapes App (available in TypeScript and Rust versions). You
            can always explore, play, and remix Scapes without an identity — create one whenever you’re ready to sign
            and share your own work.
          </p>
          <ul className="step-list">
            <li>
              <strong>Sign with your device</strong> — Use Touch ID, Face ID, or a hardware security key. Your private
              key never leaves your device.
            </li>
            <li>
              <strong>Official nodes built in</strong> — Automatically connects to the official XP Scapes nodes (
              <strong>Ulysses</strong> &amp; <strong>Odysseus</strong>) so friends can find and verify your Scapes.
            </li>
            <li id="meet">
              <strong>Share in person with a Meet QR code</strong> — Open <strong>Identity</strong> in the XP Scapes App
              and select <strong>Show Meet QR</strong> (or <strong>Copy Meet URI</strong>). Compare your full IDs face
              to face so you both know you’re connected to the right person.
            </li>
          </ul>
          <p>Never enter your PIN or share private keys on this website.</p>
          <div className="action-row">
            <a className="button green" href="/tools#app">
              Get the XP Scapes App <Icon name="next" size={17} />
            </a>
            <a className="text-link" href="/docs#people">
              How keys work <Icon name="next" size={18} />
            </a>
            <a className="text-link" href="/docs#network">
              Add a contact offline <Icon name="next" size={18} />
            </a>
          </div>
        </div>
      </section>

      <section className="row" id="check">
        <p className="eyebrow">02 / Check an identity</p>
        <div>
          <h2>Verify a public identity file.</h2>
          <p>
            Choose a public <code>keylog.json</code> file below to verify its signatures and read its permanent public
            ID — everything stays on your device. You can also drop a second copy to compare histories and spot any
            device updates or conflicts.
          </p>
          <CheckLog />
          <details>
            <summary>Where to find keylog.json</summary>
            <p>
              By default, the XP Scapes App and CLI keep your public log at{' '}
              <code>~/.xpscapes/identity/keylog.json</code> (or inside <code>XPSCAPES_HOME/identity/</code> if you set a
              custom folder).
            </p>
          </details>
        </div>
      </section>

      <section className="row">
        <p className="eyebrow">03 / Developers</p>
        <div>
          <h2>Prefer the terminal?</h2>
          <p>
            Power users and developers can create and manage signing keys directly from the command line using{' '}
            <code>xpscapes-cli</code> and OpenSSH FIDO2 keys.
          </p>
          <details>
            <summary>Set up from the command line</summary>
            <p>Install the XP Scapes command line client, then check which tools your computer has:</p>
            <pre>{`xpscapes doctor
xpscapes init --help`}</pre>
            <p>
              For a hardware-backed identity, use a FIDO2 security key plus a separate offline recovery key. When
              creating the key with OpenSSH, include <code>-O verify-required</code> and{' '}
              <code>-O application=ssh:xpscapes</code> so OpenSSH generates a key handle file.
            </p>
            <p>
              If you want to add a post-quantum signature,{' '}
              <a className="text-link" href="/docs#security">
                check which key you need
              </a>{' '}
              before running <code>init</code>.
            </p>
            <p>
              Pass your key handle and your <strong>public</strong> recovery key (keep the private recovery key
              offline):
            </p>
            <pre>{`xpscapes init --key ./device-handle --recovery ./recovery.pub
xpscapes init --show`}</pre>
            <p>
              The first command writes your signed public key log to <code>~/.xpscapes/identity/keylog.json</code>. The
              second prints your permanent public ID, which stays the same even if you rotate devices later.
            </p>
            <div className="action-row">
              <a className="button glass" href="/tools#cli">
                Get the CLI <Icon name="next" size={17} />
              </a>
            </div>
          </details>
        </div>
      </section>
    </main>
  )
}
