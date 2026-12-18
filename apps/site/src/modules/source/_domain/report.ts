export const noComparison = 'The source files have not been compared yet.'
export const noSourceId = 'The owners did not include a source file ID in this release.'
export const comparisonTimeout = 'Comparison took too long. Try the CLI with the Git repository.'

export function sourceCommand(commit: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw Error('The release has no usable commit ID.')
  return (
    'git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null -c tar.umask=022 archive --format=tar -o source.tar --end-of-options ' +
    commit
  )
}

export function progressLabel(percent: number) {
  return percent < 100 ? 'Reading source files… ' + percent + '%' : 'Comparing the source tree…'
}

export function comparisonText(actual: string, expected: string, commit: string, comment?: string, prefix?: string) {
  const result =
    actual === expected
      ? 'The source files match the signed ID. The archive gives ' +
        actual +
        '. The owners signed that ID for commit ' +
        commit +
        '.'
      : 'The source files differ from the signed ID. The archive gives ' +
        actual +
        '. The owners signed ' +
        expected +
        ' for commit ' +
        commit +
        '.'
  const origin = comment
    ? ' The archive says it came from commit ' +
      comment +
      '.' +
      (comment === commit ? '' : ' That differs from the signed commit. Only the files count in this comparison.')
    : ''
  if (actual === expected) return result + origin
  const wrapper = prefix
    ? ' All paths start with ' + prefix + '/. Check for a wrapper folder. Run git archive without --prefix.'
    : ''
  return (
    result +
    origin +
    wrapper +
    ' Git can change line endings or executable bits when it exports files. Export rules, a partial tree or an edited file can also explain a difference. Compare the original Git commit with xpscapes verify <package> --proof <proof> --source <clone>.'
  )
}
