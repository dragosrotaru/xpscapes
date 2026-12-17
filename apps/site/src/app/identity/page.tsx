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
        People who have your public ID can check your signed key history. They can use those keys to check your
        approvals across different hosts.
      </p>
      <section className="row">
        <p className="eyebrow">01 / Create your identity</p>
        <div>
          <h2>Start on your device.</h2>
          <p>
            Start with the XP Scapes command line client. Run <code>xpscapes doctor</code> and{' '}
            <code>xpscapes init --help</code>. For a hardware identity you need a FIDO2 signing key and the public part
            of a separate recovery key.
          </p>
          <p>Keep your PIN and private keys off this website. You can play a Scape without an identity.</p>
          <a className="button green" href="/tools#cli">
            Get the client <Icon name="next" size={17} />
          </a>
          <a className="text-link" href="/docs#people">
            How keys work <Icon name="next" size={18} />
          </a>
        </div>
      </section>
      <section className="row">
        <p className="eyebrow">02 / Check your ID</p>
        <div>
          <h2>Know what you share.</h2>
          <p>
            Your public ID comes from the first signed entry in your key log. You can check it here before giving it to
            a friend. Your browser reads the file on this device. This check requires a FIDO2 signature in the first
            entry.
          </p>
          <details>
            <summary>Where to find the file</summary>
            <p>
              Look for <code>identity/keylog.json</code> in your XP SCAPES folder. By default, it is in{' '}
              <code>~/.xpscapes</code> on your computer. The companion stores its own public log at{' '}
              <code>~/.xpscapes/keylog.json</code>.
            </p>
          </details>
          <CheckLog />
        </div>
      </section>
    </main>
  )
}
