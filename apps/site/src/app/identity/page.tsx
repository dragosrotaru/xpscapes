import { CheckLog } from '@/modules/identity/_components/CheckLog'
import { Icon } from '../Icons'
export const metadata = { title: 'Create and check an identity' }

export default function Identity() {
  return (
    <main className="container inner" id="main">
      <p className="eyebrow">
        <Icon name="key" />
        Identity
      </p>
      <h1>Sign your work.</h1>
      <p className="lead">
        A signature lets other people check which version of a Scape you approved. You can play and edit a Scape without
        a signing key.
      </p>
      <section className="row">
        <p className="eyebrow">01 / Create your identity</p>
        <div>
          <h2>Start on your device.</h2>
          <p>Install the XP Scapes command line client. Open a terminal and check which tools your computer has.</p>
          <pre>{`xpscapes doctor
xpscapes init --help`}</pre>
          <p>
            For this example, you need a physical security key that supports FIDO2. You also need a separate key for
            recovery. The recovery key lets you replace a lost device.
          </p>
          <details>
            <summary>Use your keys to create an ID</summary>
            <p>
              When you create the key with OpenSSH, include <code>-O verify-required</code> and{' '}
              <code>-O application=ssh:xpscapes</code>. OpenSSH creates a file called a key handle. The client uses that
              file to ask the device to sign.
            </p>
            <p>
              If you want to add a post-quantum signature,{' '}
              <a className="text-link" href="/docs#security">
                check which key you need
              </a>{' '}
              before you run <code>init</code>.
            </p>
            <p>
              Replace the first path with the path to your key handle. For the second path, use the{' '}
              <strong>public</strong> file for your recovery key. Keep the private recovery key offline.
            </p>
            <pre>{`xpscapes init --key ./device-handle --recovery ./recovery.pub
xpscapes init --show`}</pre>
            <p>
              The first command creates your signed list of keys. We call this list a key log. The second command shows
              your ID. You can keep that ID when you change devices.
            </p>
          </details>
          <p>Never enter your PIN or share private keys on this site.</p>
          <a className="button green" href="/tools#cli">
            Get the client <Icon name="next" size={17} />
          </a>
          <a className="text-link" href="/docs#people">
            How keys work <Icon name="next" size={18} />
          </a>
        </div>
      </section>
      <section className="row">
        <p className="eyebrow" id="check">
          02 / Check your ID
        </p>
        <div>
          <h2>Compare the full ID.</h2>
          <p>
            Choose the public key log below. Your browser checks the signatures on this computer. It calculates the ID
            from the first signed entry. You can check a log signed with a software key or a security key.
          </p>
          <p>
            To check your own file, compare the result with <code>xpscapes init --show</code>. To check a friend’s file,
            ask them to show you their ID in person. Compare every character. If the IDs differ, stop and ask your
            friend to check their file.
          </p>
          <details>
            <summary>Where to find the file</summary>
            <p>
              By default, the client and companion read your public log from{' '}
              <code>~/.xpscapes/identity/keylog.json</code>. The <code>~</code> means your home folder. If you set{' '}
              <code>XPSCAPES_HOME</code>, look in the <code>identity</code> folder there.
            </p>
          </details>
          <p>
            To compare two copies, start with the public key log you already know. Select the second file when prompted.
            The ID stays the same when someone changes devices. The ID of the last entry changes with each update. Both
            files stay on this device.
          </p>
          <CheckLog />
        </div>
      </section>
      <section className="row" id="meet">
        <p className="eyebrow">03 / Share your ID</p>
        <div>
          <h2>Show a friend your Meet QR code.</h2>
          <p>
            Open <strong>Identity</strong> in the{' '}
            <a className="text-link" href="/tools#companion">
              companion app
            </a>
            . Set <strong>Default Node Address</strong> to a node that holds your current public key log. Select{' '}
            <strong>Save Local Settings</strong>. If you want to publish the log there for the first time, select{' '}
            <strong>Register Key Log on Node</strong>.
          </p>
          <p>
            Select <strong>Show Meet QR</strong> or use <strong>Copy Meet URI</strong> under the code. The link starts
            with <code>xpscapes://meet</code>. It gives your friend the node address, your person ID and a hash to check
            the copy they fetch. It can also include your display name.
          </p>
          <p>
            Compare your full IDs with each other. Sharing a code does not record a meeting or give permission for
            introductions.
          </p>
          <a className="text-link" href="/docs#network">
            Check a contact or exchange a receipt offline <Icon name="next" />
          </a>
        </div>
      </section>
    </main>
  )
}
