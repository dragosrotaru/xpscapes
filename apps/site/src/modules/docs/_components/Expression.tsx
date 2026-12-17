import { Snippet } from './Tools'
import { Demo, Files, PackageLab } from './Iris'

export function Language() {
  return (
    <>
      <p>
        In Pal, the folder is the environment. A name tells the interpreter where to find a value. Pal uses Lisp syntax.
        A <code>.pal</code> file contains one expression. The path below <code>content/</code>, without the extension,
        is its name. <code>content/control/glow.pal</code> becomes <code>control/glow</code>. A media file such as{' '}
        <code>content/assets/apollo.glb</code> has the name <code>assets/apollo</code>.
      </p>
      <p>
        Try the Iris instrument. Moving glow changes the synth’s filter and the eye diagram. Play a bar before and after
        the edit. The example runs here in your browser.
      </p>
      <Demo />
      <p>
        These six files form Iris. Select <code>control/glow</code> to see what reads it. Select <code>band/keys</code>{' '}
        to see what it needs. The inspector follows dependencies through intermediate files.
      </p>
      <Files />
      <h3>Read a filter from the inside out</h3>
      <ol>
        <li>
          Numbers such as <code>300</code> are literal values. A quoted string such as <code>"Iris"</code> is text. A
          bare name can refer to a file, a signal or a word in scope.
        </li>
        <li>
          In a calculation the operator comes first. <code>(* 1800 control/glow)</code> multiplies the value in the file
          by 1,800.
        </li>
        <li>
          The outer <code>+</code> adds 300. With glow at 0.55, the result is 1,290 Hz.
        </li>
        <li>
          In <code>(filter lowpass :cutoff …)</code>, <code>lowpass</code> selects the filter type. The name{' '}
          <code>:cutoff</code> gives the result a job. Higher frequencies become quieter above that point.
        </li>
      </ol>
      <p>
        The header <code>scape.pal</code> sits outside content. It selects language 1 by default. Iris selects 2. The
        reader knows both versions. Changing the Git branch can change the harness itself. Changing a header selects a
        language that the installed harness already understands. For instance, the first reader treats <code>1e-7</code>{' '}
        as a name. The second reads a number. The same text can have a different meaning.
      </p>
    </>
  )
}

export function Controls() {
  return (
    <>
      <p>
        The studio inspects an expression and the operations it calls. It can show level, pitch and envelope controls
        for a synth, or panels and glow for a picture. The ranges and units come from the operation definitions. A
        control can be generated when the player knows what a parameter means. A custom interface can choose its own
        controls.
      </p>
      <p>
        Follow <strong>reads</strong> to see what travels with a synth. Follow <strong>used by</strong> to see what a
        change to glow affects. The eye needs glow too, but copying the synth alone does not pull in the eye.
      </p>
      <p>
        In First Light, <code>control/glow</code> contains <code>(swell)</code>. Its definition in{' '}
        <code>content/words/swell.pal</code> reads the clock signal <code>bars</code>. This gives the light a rhythm.
        See which other entries will change before you edit it.
      </p>
      <Snippet
        title="Terminal / First Light"
        code={`node apps/player/tools/scape.ts --entry control/glow --bars 2
node apps/player/tools/scape.ts --control 'control/glow#@swell:length' --value 8 --bars 2`}
      />
      <p>
        The second command previews <code>(swell :length 8)</code> in memory. At bar 2 the result changes from 0.85 to
        0.5. Each reader of glow receives the new value. To change only the synth, edit its own oscillator level
        instead.
      </p>
      <p>
        In the live studio an ordinary slider writes to the file. Use <strong>Audition</strong> to preview a change and{' '}
        <strong>Keep edit</strong> to save it. If a replacement expression cannot be read, the live environment reports
        a fault and keeps the previous valid form. Fix the source and save again.
      </p>
    </>
  )
}

export function Performance() {
  return (
    <>
      <p>
        Open <code>band/keys</code> in the <a href="#language">Iris inspector</a>. The first name points to{' '}
        <code>synth/prism</code>, a patch with two oscillators, a filter and an envelope.
      </p>
      <ol>
        <li>
          The clock divides a bar into 16 steps. At 120 BPM a sixteenth note takes 125 ms. A zero plays the root of the
          scale. A dot is a rest.
        </li>
        <li>
          At a hit the player reads the scale degree, evaluates the patch and schedules a note. <code>:gate 3</code>{' '}
          holds it for three steps. <code>:level 0.45</code> sets the instrument level. The envelope controls its
          attack, decay, sustain and release.
        </li>
        <li>
          Visual layers can read the same entries, along with signals such as <code>bars</code> and <code>kick</code>.
          The expression <code>(+ 0.1 (* 0.2 control/glow))</code> sets the eye size. <code>stack</code> combines the
          layers.
        </li>
        <li>
          The full player compiles the picture for WebGPU. Mirage has a dedicated WebGL 2 renderer for its model and
          light. The guide’s eye is a diagram. Open Iris in the full player below to see its complete picture.
        </li>
      </ol>
      <p>
        Look in <code>apps/player/src/modules/audio</code> for the audio clock and mixer. The studio’s live environment
        is in <code>apps/player/src/modules/studio/live</code>. The language reader and picture compiler live in{' '}
        <code>packages/scape-core/src/modules/lisp</code>.
      </p>
    </>
  )
}

export function Extension() {
  return (
    <>
      <dl>
        <dt>Content</dt>
        <dd>
          Start here. Combine existing operations, define a reusable word in <code>content/words/</code>, or add a
          sound, model or image. A new combination of oscillators is a patch.
        </dd>
        <dt>Plugin</dt>
        <dd>
          Add an operation when the language lacks it. A new oscillator algorithm belongs in the synthesis plugin. A new
          voice or picture layer needs an implementation and parameter descriptions. Register it in{' '}
          <code>packages/plugins/index.ts</code> and rebuild the player.
        </dd>
        <dt>Harness</dt>
        <dd>
          Change the reader, clock or control generator when the same rule must apply across operations. A branch can
          carry its own implementation. Compare it with the common ancestor before sharing a capability with other
          Scapes.
        </dd>
      </dl>
      <p>
        A name such as <code>voice/synth@1</code> identifies a versioned capability. The header can list operations
        under <code>:used</code> and mark a subset as essential under <code>:requires</code>. The player checks these
        against its profile. A missing requirement blocks that playback path. Opening a package cannot install
        TypeScript plugins.
      </p>
      <Snippet
        title="scape.pal / a picture with optional audio"
        code={`(scape "River"
  :language 2
  :used (layer/rings@1 voice/synth@1)
  :requires (layer/rings@1))`}
      />
      <p>
        A full player with rings can meet this declaration. An audio-only player lacks the required layer. The{' '}
        <code>headless</code> and <code>hardware</code> profiles depend on capabilities the host supplies explicitly. A
        new interpreter can share a project root if it implements the declared language. A different interpreter does
        not create a separate history.
      </p>
      <h3>Build a reusable operation</h3>
      <ol>
        <li>
          Read <code>packages/plugins/rings.ts</code>. Its <code>defaults</code> expose speed and glow. Its compiler
          passes each value through <code>c.number</code> so a literal, a formula or a named control can drive the same
          shader.
        </li>
        <li>
          Give your layer a unique name. Check the arguments and return WGSL, the shader language for WebGPU. For an
          audio voice, provide <code>play</code> and describe the parameters with a key, a fallback and bounds. The
          voice receives the evaluated values in <code>note.parameters</code>.
        </li>
        <li>
          Register the implementation in <code>packages/plugins/index.ts</code>. Test the default and a linked input.
          Rebuild. Share the code and its tests with anyone who needs that capability. Other Scapes can then use it
          through Pal.
        </li>
      </ol>
      <p>
        If the whole interaction needs different rules, change the harness on your branch. Treat that checkout as
        executable code. A recipient who wants the new behavior must choose to run a compatible implementation.
      </p>
      <h3>Give a work its own interface</h3>
      <p>
        A package can include <code>public/screens/&lt;name&gt;/index.html</code> and local resources. The viewer offers
        a separate button for each screen. It accepts a restricted set of HTML and opens it in an isolated frame. A
        script must match a digest on the viewer’s reviewed list in <code>screen-policy.ts</code>. Signing the package
        gives no permission to run a new script.
      </p>
      <h3>Change where an expression runs</h3>
      <p>
        A <strong>Space</strong> takes package bytes, an expected manifest, the entry name and optional signals. The
        local provider runs in the current process. The worker provider starts a Node.js worker with a time limit and
        the caller’s file permissions. A worker alone provides no isolation for untrusted code.
      </p>
    </>
  )
}

export function Reuse() {
  return (
    <>
      <p>
        A <code>.scape</code> file contains a selection of files. Its <strong>manifest</strong> lists each path, SHA-256
        digest and size in sorted order. Identical bodies travel once. A <strong>pin</strong> is the digest you expect
        for that manifest.
      </p>
      <p>
        Move tempo and watch the first digest change. The second identifies the synth and everything it reads. The synth
        has no tempo input, so its digest stays fixed. Change glow and both digests change. The controls also update the{' '}
        <a href="#language">Iris instrument</a>.
      </p>
      <PackageLab />
      <p>
        A <strong>closure</strong> includes an entry’s dependencies and the context needed to interpret them. A band can
        depend on the host’s key, scale and tempo by convention. Auditioning a borrowed part keeps the receiving Scape’s
        settings. Check the result in that context.
      </p>
      <dl>
        <dt>
          <code>form1:</code>
        </dt>
        <dd>
          Identifies a parsed expression on request. A name in a Pal file still resolves through the Scape’s scope.
        </dd>
        <dt>
          <code>closure1:</code>
        </dt>
        <dd>
          Identifies the resolved selection, including its language, normalized expressions, context, media identities
          and signals.
        </dd>
        <dt>
          <code>sha256:</code>
        </dt>
        <dd>
          Identifies exact bytes. A manifest pin covers the selected paths and files. It does not say who created them
          or who may reuse them.
        </dd>
      </dl>
      <h3>How content-addressable storage works</h3>
      <p>
        A file path is a convenient local name. A digest identifies a specific value. Change only the spacing of a
        formula and the file bytes change, even if the parser builds the same form. Change the file behind a name and
        the formula can stay the same while its closure changes.
      </p>
      <p>
        The package stores identical bodies once. The host indexes the closures it can resolve from published content.
        An asset can participate in several closures without needing a permanent public URL. A hash lets you check a
        copy. Keep the bytes somewhere you can reach, check the sharing terms and keep private material out of public
        selections. This format does not automatically replicate assets across hosts.
      </p>
      <h3>Store large files by content</h3>
      <p>
        Two Scapes can call the same recording different names. The HyperFS file ID combines its SHA-256 digest and byte
        count. The <code>StorageBackend</code> interface offers <code>add</code> and <code>get</code> by that ID. The
        local implementation keeps one object per digest.
      </p>
      <Snippet
        title="Terminal / make and restore a private copy"
        code={`store=$(mktemp -d)
src=apps/site/examples/mirage/content
node apps/player/tools/assets.ts pack "$src" "$store/pointers" --store "$store/objects"
node apps/player/tools/assets.ts restore "$store/pointers" "$store/restored" --store "$store/objects"
diff -qr "$src" "$store/restored"`}
      />
      <p>
        The first copy uses Git LFS pointer files for recognized media. The pointers name the bytes and their size. The
        storage provider decides where to fetch them. Restore checks both values. Expect the final comparison to print
        nothing. The commands leave Git settings alone and contact no server. Keep the copy private because the tool
        copies other files in the folder too.
      </p>
      <h3>Make a package from a reviewed list</h3>
      <p>
        This example uses Mirage’s local file list. Inspect it before packing. Include every asset your entries need.
        The output goes to a new temporary folder.
      </p>
      <Snippet
        title="Terminal / pack, check and select"
        code={`out=$(mktemp -d)
src=apps/site/examples/mirage
cat "$src/selection.json"
pin=$(node apps/player/tools/package.ts pack "$out/mirage.scape" "$src" "$src/selection.json")
node apps/player/tools/package.ts check "$out/mirage.scape" "$pin"
node apps/player/tools/reuse.ts "$out/mirage.scape" words/tide --pin "$pin" --save "$out/tide.json"
node apps/player/tools/space.ts worker "$out/mirage.scape" "$pin" picture`}
      />
      <p>
        Expect <code>pinMatched</code> to be true. The reuse command saves reference metadata. The worker returns a
        digest of compiled picture code. A static reference (<code>@static</code>) pins a selection. A dynamic reference
        (<code>@dynamic</code>) uses a signed release and your trust records to check a candidate update. With a saved
        reference, it accepts the same release or its direct successor. Playback never fetches a new version on its own.
      </p>
      <p>
        For an editable copy of a local expression, run{' '}
        <code>node apps/player/tools/scape.ts --entry control/glow --export "$out/glow"</code> from First Light. The new
        folder contains the control and its word definition.
      </p>
    </>
  )
}
