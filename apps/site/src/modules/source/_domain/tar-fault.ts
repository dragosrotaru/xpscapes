const messages = {
  'tar-compressed': 'The file is compressed. Uncompress it (gunzip), or make it with the command below.',
  'tar-length': 'The length of the file is not a multiple of 512 bytes. The file is cut, or it is not a tar archive.',
  'tar-zero': 'The archive holds a block of zero bytes before more entries. git archive does not write this.',
  'tar-after-end': 'The archive holds bytes that are not zero after its end. git archive does not write this.',
  'tar-cut': 'The archive ends before its end mark. The file is cut. Download it or make it again.',
  'tar-magic': 'A header is not in the POSIX ustar form. git archive does not write this.',
  'tar-checksum': 'A header has a wrong checksum. The archive is damaged.',
  'tar-number': 'A header holds a number that is not plain octal. git archive does not write this.',
  'pax-global':
    'The global pax header is not the first header, comes twice, or does not hold one commit ID and nothing else.',
  'pax-key':
    'A pax header sets "<key>". The page reads only the keys that git archive writes: path and linkpath, each once.',
  'pax-big':
    'A pax header is larger than 8 KiB. The page cannot check this archive. Check a Git clone with xpscapes verify --source.',
  'pax-record': 'A pax header holds a record that is not "<length> <key>=<value>".',
  'pax-alone': 'A pax header is not followed by a file, a link or a folder.',
  'pax-name': 'A pax header gives <p>, and the header after it holds another name. git archive does not write this.',
  'tar-size': 'The link or folder <p> has a size. git archive does not write this.',
  'tar-type': '<p> is <type>. git archive writes only files, links and folders.',
  'tar-folder':
    'The archive holds the folder <p> with nothing under it. A Git tree has no empty folder, and Git writes a submodule so. A release cannot hold a submodule.',
  'tar-twice': 'The archive holds <p> twice.',
  'tar-attributes':
    '<p> sets <attr>. git archive changes or leaves out files under this setting, so an archive cannot show the signed bytes. Check a Git clone with xpscapes verify --source.',
  'tar-big': 'The archive is larger than 5 GiB. The files of a release are at most 4 GiB together.',
}

export class ArchiveFault extends Error {
  readonly code: keyof typeof messages
  readonly text: string
  constructor(code: keyof typeof messages, text: string) {
    super(text)
    this.code = code
    this.text = text
  }
}

export function refuse(code: keyof typeof messages, fields: Record<string, string> = {}): never {
  // Substitute only template slots. A filename can itself contain angle brackets or dollar signs.
  throw new ArchiveFault(
    code,
    messages[code].replace(/<(p|type|key|attr)>/g, (slot, key) => fields[key] ?? slot),
  )
}
