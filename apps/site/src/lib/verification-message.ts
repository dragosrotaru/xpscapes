// The shared reader also serves the command-line client. Keep its evidence and replace client-only instructions.
export function verificationMessage(text: string) {
  if (text === 'Missing chain from the last accepted release.')
    return 'This release does not connect to the one you saved. If you skipped releases, check each one in order and save the updated trust file after each check. If the histories disagree, confirm the release ID with the owners.'
  if (text.includes('xpscapes owners follow')) {
    const ids = text.match(/stmt1:[0-9a-f]{64}/g) ?? []
    return [
      'Ownership records disagree. Check the IDs with the owners before choosing which record to follow.',
      ...ids,
    ].join(' ')
  }
  if (text.includes('Run xpscapes verify --reset'))
    return 'The ownership history disagrees with your last accepted release. Keep your current trust file and check the release ID with the owners.'
  return text.replace('Run xpscapes owners status.', 'Compare the accepted change with the one in your trust file.')
}
