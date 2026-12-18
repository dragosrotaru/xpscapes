import { Snippet } from './Tools'
import { Demo, Files, PackageLab } from './Iris'
import s from './Guide.module.css'

export function Language() {
  return (
    <>
      <p>
        Jane uses one number called <code>control/glow</code> to set the size of the eye and the tone of the
        synthesizer. A synthesizer, or synth, makes sound from electrical or digital signals.
      </p>
      <ol>
        <li>
          Select <strong>Play one bar</strong>. You will hear four notes.
        </li>
        <li>
          Move the slider to <code>0.8</code>. Watch the eye open.
        </li>
        <li>
          Play the notes again. They sound brighter. Select <strong>Reset</strong> to return to Jane’s settings.
        </li>
      </ol>
      <Demo />
      <p className={s.compare}>
        <strong>Think of a spreadsheet.</strong> Two formulas use the same cell. Change the cell and both results
        change. In Iris, the two formulas use the same file.
      </p>
      <h3>Read a Pal file</h3>
      <p>
        Pal is the language Jane used to write Iris. Each <code>.pal</code> file contains one{' '}
        <strong>expression</strong>. An expression can be a number, a piece of text, a calculation or an instruction to
        the player.
      </p>
      <p>
        The file <code>content/control/glow.pal</code> contains a number. To use it in another file, remove{' '}
        <code>content/</code> and the file extension. That gives you the name <code>control/glow</code>. The same rule
        gives a model at <code>content/assets/apollo.glb</code> the name <code>assets/apollo</code>.
      </p>
      <details>
        <summary>Play your own recording in a Scape</summary>
        <ol>
          <li>
            Open{' '}
            <a href="/explore" target="_blank" rel="noreferrer">
              Explorer ↗
            </a>
            . Select <strong>New Scape</strong>, then <strong>Pal expressions</strong>. Give the Scape a title and
            select <strong>Create in this tab</strong>.
          </li>
          <li>
            Open <strong>Add a media file</strong>. Choose a short sound you can share. Set the media name to{' '}
            <code>assets/bell</code>. The package keeps the original bytes, including metadata.
          </li>
          <li>
            Select <strong>Review media</strong>. Check the path, size and hash. Choose <strong>Keep change</strong>.
            You have added the recording. Now tell the player when to play it.
          </li>
          <li>
            Select <strong>Review play/bell</strong>. This expression plays the recording at the start of each bar.
            Select <strong>Preview copy</strong> to hear it, then <strong>Keep change</strong>.
          </li>
          <li>
            Change the <code>level</code> control to adjust the volume. Choose <strong>Download draft</strong> to save
            both the recording and its instructions.
          </li>
        </ol>
        <Snippet title="play/bell" code="(sample assets/bell :level 0.3)" />
        <p>
          Use the same steps with an image, 3D model or video. The editor suggests a layer for the picture. If the Scape
          already has a picture, add the layer inside its stack.
        </p>
      </details>
      <p>
        Select <strong>control/glow</strong> to see the number. Select <strong>synth/prism</strong> to see how the synth
        uses it.
      </p>
      <Files />
      <h3>Read the calculation</h3>
      <p>
        Pal uses Lisp syntax. Put the operation first and its inputs after it. Start with the innermost parentheses.
      </p>
      <ol>
        <li>
          <code>(* 1800 control/glow)</code> multiplies the glow value by 1,800. At <code>0.55</code>, the result is
          990.
        </li>
        <li>
          <code>(+ 300 (* 1800 control/glow))</code> adds 300. The result is 1,290.
        </li>
        <li>
          The synth uses this result as the <strong>cutoff</strong> of its filter. The filter reduces the level of
          frequencies above 1,290 hertz (Hz).
        </li>
      </ol>
      <p>
        At <code>0.8</code>, the cutoff rises to 1,740 Hz. The filter lets more high frequencies through. That is why
        the sound gets brighter.
      </p>
      <details>
        <summary>How does the player read a Pal file?</summary>
        <p>
          Open <code>scape.pal</code> in the example. This file gives Iris its title and declares{' '}
          <code>:language 2</code>. The player also uses Pal 2 if you leave out that setting. It stops if the file
          requests a different version.
        </p>
        <p>
          Pal reads <code>1e-7</code> as the number 0.0000001. In a text value, <code>{String.raw`\n`}</code> starts a
          new line. Write <code>{String.raw`\\`}</code> for one backslash.
        </p>
      </details>
    </>
  )
}

export function Controls() {
  return (
    <>
      <p>
        Jane wants to turn down the keys without changing the eye. She needs a control for the volume of the keys. The
        glow slider changes both sound and picture.
      </p>
      <p>
        In the <a href="#language">Iris file list</a>, select <code>band/keys</code>. Find <code>:level 0.45</code>. The
        player knows that <code>level</code> controls volume. The code for the instrument gives the studio the range of
        permitted values. The studio uses that information to draw a slider.
      </p>
      <p className={s.compare}>
        <strong>Think of a form that a program builds from a schema.</strong> A form can use minimum and maximum values
        to set the limits of a number field. The studio uses the instrument settings to build controls. A Scape can also
        have its own interface.
      </p>
      <h3>Find out what else will change</h3>
      <dl>
        <dt>Reads</dt>
        <dd>
          Which files does this part need? Select <code>synth/prism</code>. The synth reads <code>control/glow</code>.
          Ben needs both files to copy the sound.
        </dd>
        <dt>Used by</dt>
        <dd>
          Which parts depend on this file? Select <code>control/glow</code>. The list includes the picture, the synth
          and the keys that play the synth.
        </dd>
      </dl>
      <p>
        In this guide, edits stay in the browser until you download a copy. In the studio, a slider can write to the
        file. Use <strong>Audition</strong> to try a change first. Select <strong>Keep edit</strong> to save it.
      </p>
      <p>
        If the studio cannot read a new expression, it shows an error. It continues to play the last version it could
        read. Correct the file and save it again.
      </p>
      <details>
        <summary>Try a control that changes with time</summary>
        <p>
          From the <a href="#source">full source folder</a>, try First Light in <code>examples/first-light/</code>. Its{' '}
          <code>control/glow</code> file contains <code>(swell)</code>. The file <code>content/words/swell.pal</code>{' '}
          defines how glow changes as the music plays.
        </p>
        <Snippet
          title="Source folder / preview two settings in First Light"
          code={`src=examples/first-light/content
node apps/player/tools/scape.ts "$src" --entry control/glow --bars 2
node apps/player/tools/scape.ts "$src" --control 'control/glow#@swell:length' --value 8 --bars 2`}
        />
        <p>
          Both commands read the value at bar 2. The first gives <code>0.85</code>. The second extends the cycle to
          eight bars and gives <code>0.5</code>. Neither command changes your files.
        </p>
      </details>
    </>
  )
}

export function Performance() {
  return (
    <>
      <p>
        In the <a href="#language">Iris file list</a>, open <code>band/keys</code>. The name <code>synth/prism</code>{' '}
        selects the sound. The numbers after <code>:notes</code> tell the player which notes to play.
      </p>
      <ol>
        <li>
          <strong>Read the rhythm.</strong> Iris divides one bar of music into 16 steps. At 120 beats per minute (BPM),
          each step lasts 125 milliseconds. A dot is a rest. A zero plays the first note of the scale.
        </li>
        <li>
          <strong>Set the duration and level.</strong> The setting <code>:gate 3</code> holds the note for three steps.
          The setting <code>:level 0.45</code> controls the volume of the keys.
        </li>
        <li>
          <strong>Make the sound.</strong> Open <code>synth/prism</code>. Two oscillators generate repeating waves. The
          filter changes the tone. The envelope controls how the volume rises and falls during each note.
        </li>
        <li>
          <strong>Draw the picture.</strong> Open <code>picture</code>. The formula{' '}
          <code>(+ 0.1 (* 0.2 control/glow))</code> sets the eye size. At <code>0.55</code>, the result is{' '}
          <code>0.21</code>. The <code>stack</code> operation combines the eye, rings and mist.
        </li>
      </ol>
      <p>
        The eye above illustrates the calculation. To see all the layers, select <strong>Open in player</strong> in the{' '}
        <a href="#reuse">package example</a>. The full player uses WebGPU to draw the picture.
      </p>
      <details>
        <summary>Where to find the playback code</summary>
        <p>
          The audio clock and mixer are in <code>apps/player/src/modules/audio</code>. The studio handles file changes
          in <code>apps/player/src/modules/studio/live</code>. The code that reads Pal and converts a picture into
          instructions for the graphics processor is in <code>packages/scape-core/src/modules/lisp</code>.
        </p>
      </details>
    </>
  )
}

export function Reuse() {
  return (
    <>
      <p>
        Ben wants the sound of Jane’s synth in his own Scape. The file <code>synth/prism</code> uses{' '}
        <code>control/glow</code>. We call glow a <strong>dependency</strong> because the synth needs it. Ben can take
        both files without taking the picture.
      </p>
      <h3>See which changes affect the sound</h3>
      <p>
        A <strong>hash</strong> is a value that a program calculates from data. XP Scapes uses hashes as identifiers
        (IDs). The first ID below covers the files in Iris. The second covers the synth and what it needs.
      </p>
      <ol>
        <li>
          Change <strong>tempo</strong>. Only the package ID changes. The synth definition does not use tempo.
        </li>
        <li>
          Change <strong>control/glow</strong>. Both IDs change. The filter uses that value.
        </li>
        <li>
          Turn on <strong>Show glow in the picture</strong>. This adds a text layer to the picture and lists it in{' '}
          <code>scape.pal</code>. The synth ID stays the same. Open <a href="#language">the file list</a> to see the new
          expression in <code>picture</code>.
        </li>
        <li>
          Select <strong>Open in player</strong>. Under <strong>Shared controls</strong>, move <strong>Glow</strong>.
          Watch the eye, the label and the filter cutoff change together. The label rounds the value to two decimal
          places.
        </li>
      </ol>
      <PackageLab />
      <p>
        Changes in the player last until you close it. To keep a setting, choose it here and select{' '}
        <strong>Download iris.scape</strong>. The package contains all six files and has no signature. The glow slider
        here also updates the <a href="#language">earlier example</a>.
      </p>
      <h3>Try the synth in another Scape</h3>
      <ol>
        <li>
          Open{' '}
          <a href="/explore" target="_blank" rel="noreferrer">
            Explorer
          </a>
          . Select <strong>Try Iris</strong> to open Jane’s original version.
        </li>
        <li>
          Select <strong>synth/prism</strong>. Expand <strong>Reuse synth/prism</strong>. You can see which files the
          synth needs.
        </li>
        <li>
          Under <strong>Receiving Scape</strong>, choose the edited <code>iris.scape</code> file you downloaded above.
          If you changed glow, you will see which files would change when you copy Jane’s synth.
        </li>
        <li>
          Select <strong>Open preview</strong> to try the result. Choose <strong>Save remix</strong> to keep a separate
          package.
        </li>
      </ol>
      <p>
        The remix keeps the receiving Scape’s ideas and adds a record of the part you borrowed. It leaves out custom
        screens. A source record helps you trace a part. You still need permission to reuse it.
      </p>
      <details>
        <summary>Did the borrowed part change?</summary>
        <p>
          Jane publishes a second release of Iris. She changes the tempo and leaves the synth and glow alone. The
          package ID changes. The part ID for <code>synth/prism</code> stays the same. If Jane changes{' '}
          <code>control/glow</code> in the next release, the part ID changes too.
        </p>
        <ol>
          <li>
            Open a signed release in <a href="/explore">Explorer</a> and check owner approval with your own trust file.
          </li>
          <li>
            Select the part and open <strong>Reuse</strong>. Choose{' '}
            <strong>Include the project, branch and release in the source record</strong>. Select{' '}
            <strong>Save reference</strong>. Keep its original file name.
          </li>
          <li>
            Open the next release. Check its approval and select the same part. Turn on the same option. Choose your
            saved file under <strong>Earlier source record</strong>.
          </li>
        </ol>
        <p>
          Explorer accepts the same release or its immediate successor. If you skipped one, check the missing release
          first and save its reference. The comparison leaves both copies alone.
        </p>
        <p>
          To see which parts a remix credits, open the remix and expand <strong>Source credits</strong>. The record
          identifies the original files. The person who made the remix may have changed them.
        </p>
      </details>
      <details>
        <summary>Which files changed in a remix?</summary>
        <p>
          In Explorer, open the remix. Under <strong>Source credits</strong>, choose <strong>Compare files</strong>.
          Select the original <code>.scape</code> file. Explorer checks its package ID against the saved record before
          it compares the part.
        </p>
        <p>
          The part ID treats extra spaces and comments as equivalent. It includes media bytes and the name a Scape uses
          to find a file. It leaves out the extension. For example, <code>bell.wav</code> and <code>bell.mp3</code> with
          the same bytes can give the same part ID. The extension can change how a player opens the file.
        </p>
        <p>
          Compare files checks the paths and bytes for the part and the files it reads. For the exact release, check the
          manifest ID and owner approval.
        </p>
      </details>
      <h3>Why one expression has several IDs</h3>
      <p>
        Suppose Jane adds a space between two numbers in a formula. The file changes, but the calculation stays the
        same. Now suppose she edits the file that the formula reads. The calculation can give a new result even though
        the formula looks the same.
      </p>
      <dl>
        <dt>
          <code>sha256:</code>
        </dt>
        <dd>
          Identifies exact bytes. A package includes a sorted list of file names, sizes and hashes. We call this list
          the <strong>manifest</strong>. The package ID is the hash of this list.
        </dd>
        <dt>
          <code>form1:</code>
        </dt>
        <dd>
          Identifies the expression after the reader has interpreted its syntax. Extra space between numbers does not
          change this ID. Changing the value of a file the expression reads does not change it either.
        </dd>
        <dt>
          <code>closure2:</code>
        </dt>
        <dd>
          Identifies the expression together with its dependencies and the settings it needs. This group is a{' '}
          <strong>closure</strong>. The ID accounts for the language, other expressions, media and inputs such as the
          clock.
        </dd>
      </dl>
      <p className={s.compare}>
        <strong>
          Think of a <a href="https://docs.docker.com/dhi/core-concepts/digests/">Docker image digest</a>.
        </strong>{' '}
        A tag such as <code>latest</code> can point to a newer image tomorrow. A digest identifies one image. In XP
        Scapes, a branch can move. A saved manifest hash, or <strong>pin</strong>, lets you check one package.
      </p>
      <p>
        A hash lets Ben check a copy once he has it. He still needs access to the files and permission to reuse them. He
        should also listen to the result. A part can use the tempo, scale or key of the Scape that plays it.
      </p>
      <details>
        <summary>Copy a part or check for an update</summary>
        <p>
          Run these commands from the <a href="#source">full source folder</a>. This example uses Mirage, the homepage
          Scape. First read the list of files that will go into the package.
        </p>
        <Snippet title="Source folder / inspect the list" code="cat apps/site/examples/mirage/selection.json" />
        <Snippet
          title="Source folder / check a package and save a reference"
          code={`out=$(mktemp -d)
src=apps/site/examples/mirage
pin=$(node apps/player/tools/package.ts pack "$out/mirage.scape" "$src" "$src/selection.json")
node apps/player/tools/package.ts check "$out/mirage.scape" "$pin"
node apps/player/tools/reuse.ts "$out/mirage.scape" words/tide --pin "$pin" --save "$out/tide.json"
node apps/player/tools/space.ts worker "$out/mirage.scape" "$pin" picture`}
        />
        <p>
          Look for <code>pinMatched</code> with the value <code>true</code>. The reuse command writes a reference to{' '}
          <code>words/tide</code> in <code>tide.json</code>. It saves IDs. Keep the actual package too. The final
          command checks the picture in a separate worker and returns a hash of the graphics code.
        </p>
        <p>
          A <strong>static reference</strong> (<code>@static</code>) selects one exact copy. A{' '}
          <strong>dynamic reference</strong> (<code>@dynamic</code>) lets you check a later signed release. You supply
          the release proof and the owner records you trust. With a saved reference the tool accepts the same release or
          the next one in order. Playback never updates the part automatically.
        </p>
        <p>
          To get editable files, try this example with an unchanged copy of First Light. It exports the glow control and
          the definition of <code>swell</code> into a new folder.
        </p>
        <Snippet
          title="Source folder / export two files from First Light"
          code={`out=$(mktemp -d)
node apps/player/tools/scape.ts examples/first-light/content --entry control/glow --export "$out/glow"
echo "$out/glow"`}
        />
      </details>
      <details>
        <summary>How HyperFS stores large files by content</summary>
        <p>
          Two Scapes can give one recording different names. HyperFS identifies the recording by the SHA-256 hash of its
          bytes and its size. This is <strong>content-addressable storage</strong>. The local store keeps one copy of
          each distinct file.
        </p>
        <p>
          The tool uses the same short text pointers as <a href="https://git-lfs.com/">Git LFS</a>. Each pointer
          contains the file hash and size. Here the tool puts the media in a folder on your computer. It does not change
          Git settings or upload anything.
        </p>
        <Snippet
          title="Source folder / store and restore Mirage media"
          code={`store=$(mktemp -d)
src=apps/site/examples/mirage/content
node apps/player/tools/assets.ts pack "$src" "$store/pointers" --store "$store/objects"
node apps/player/tools/assets.ts restore "$store/pointers" "$store/restored" --store "$store/objects"
diff -qr "$src" "$store/restored"`}
        />
        <p>
          The first command after setup copies the content folder and replaces media files in the copy with pointers.
          Restore reads each pointer, fetches the file and checks the size and hash. The final comparison prints nothing
          if all files match.
        </p>
        <p>
          Keep this copy private. It includes other files from the content folder, including any private notes. A
          developer can connect another store by implementing <code>add</code> and <code>get</code> in{' '}
          <code>StorageBackend</code>.
        </p>
      </details>
    </>
  )
}

export function Extension() {
  return (
    <>
      <p>Ben wants to change the way Iris sounds. First he decides what needs to change.</p>
      <dl>
        <dt>Content</dt>
        <dd>
          To mix two existing sounds, edit the Pal files. To repeat a calculation, give it a name in{' '}
          <code>content/words/</code>. Other expressions can use that name.
        </dd>
        <dt>Plugin</dt>
        <dd>
          To add a new way to generate sound, write a TypeScript module that implements the operation. We call this
          module a plugin. Other Scapes can use it once their players include the plugin.
        </dd>
        <dt>Harness</dt>
        <dd>
          To change how the player keeps time for every instrument, change the harness on your branch. The branch can
          also include a different interpreter, the program that reads and runs expressions.
        </dd>
      </dl>
      <h3>Tell the player which features you need</h3>
      <p>
        A <strong>capability</strong> is a feature with a name and version. For example, <code>layer/rings@1</code>{' '}
        means version 1 of the rings effect. Put the features the Scape uses in <code>:used</code>. List the ones it
        cannot play without in <code>:requires</code>.
      </p>
      <Snippet
        title="Example scape.pal / rings required, synth optional"
        code={`(scape "River"
  :language 2
  :used (layer/rings@1 voice/synth@1)
  :requires (layer/rings@1))`}
      />
      <p>
        A player that supports rings meets this requirement. A player that can only play audio lacks the required layer.
        Each player lists the features it supports in a <strong>profile</strong>. A player that runs without a display
        or controls hardware must supply its list explicitly.
      </p>
      <p className={s.compare}>
        <strong>
          Think of{' '}
          <a href="https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#peerdependencies">
            peer dependencies in npm
          </a>
          .
        </strong>{' '}
        A plugin can specify which version of a host library it needs. Here the Scape specifies what it needs from the
        player. Opening the file never installs a plugin.
      </p>
      <details>
        <summary>Add an operation to the player</summary>
        <ol>
          <li>
            Read <code>packages/plugins/rings.ts</code>. Its default settings give the controls their names and starting
            values. The function <code>c.number</code> accepts a number, a calculation or a link to another value.
          </li>
          <li>
            Give the new operation a unique name. For a visual layer, check the inputs and return code in WGSL, the
            shader language for WebGPU. A shader tells the graphics processor how to draw the image.
          </li>
          <li>
            For a new instrument, implement <code>play</code>. Give each adjustable value a name, default and limits.
            The player supplies the values in <code>note.parameters</code>.
          </li>
          <li>
            Register the module in <code>packages/plugins/index.ts</code>. Rebuild the player. Test the default setting
            and a setting that reads a file. Share the module with its tests.
          </li>
        </ol>
        <p>
          Review the code before you run a custom player. Two different interpreters can read the same language.
          Changing the interpreter does not require a new project or a new history.
        </p>
      </details>
      <details>
        <summary>Give a Scape its own screen</summary>
        <p>
          Use the package tool in the source folder to include <code>public/screens/&lt;name&gt;/index.html</code> and
          its local files. Put each file in the selection list. The client command <code>xpscapes pack</code> omits
          these screens.
        </p>
        <p>
          The viewer gives each screen a button. It opens the screen in a separate browser frame and accepts a limited
          set of HTML. It can run a script only if the script’s hash appears in the reviewed list in{' '}
          <code>screen-policy.ts</code>. The author’s signature cannot grant that permission.
        </p>
      </details>
      <details>
        <summary>Run a calculation in a worker thread</summary>
        <p>
          A <strong>Space</strong> gives different programs the same way to run a calculation. Give it the package, the
          expected manifest hash, the name of the expression and any live inputs. It returns a number or a hash of the
          graphics code.
        </p>
        <p>
          The local provider runs in the current process. The worker provider uses a new Node.js worker thread and stops
          it after ten seconds. Both have the same file permissions as the calling program. A worker cannot protect your
          files from untrusted code.
        </p>
      </details>
    </>
  )
}
