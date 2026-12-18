# Prints the full case folding (the lines of CaseFolding.txt with status C or F) of each code point that the caller
# names. apps/player/tools/unicode-tables.ts runs it as `python3 -I unicode-casefold.py` with only PATH set.
# stdin: JSON {"ranges": [[lo, hi], ...]} (inclusive decimal code points that Unicode 16.0 assigns).
# stdout: JSON {"python", "unicode", "fold": [[code point, [targets]], ...]}, only where str.casefold() changes it.
# It refuses a Python whose Unicode data is older than 16.0.0, and a code point that the caller assigns and this
# Python does not.
import json
import sys
import unicodedata

version = tuple(int(x) for x in unicodedata.unidata_version.split('.'))
if version < (16, 0, 0):
    sys.exit('This Python has Unicode ' + unicodedata.unidata_version + '. The table needs Unicode 16.0.0 or later.')
ranges = json.load(sys.stdin)['ranges']
fold = []
for lo, hi in ranges:
    for cp in range(lo, hi + 1):
        c = chr(cp)
        if unicodedata.category(c) == 'Cn':
            sys.exit('U+%04X is assigned in Node and not in this Python.' % cp)
        f = c.casefold()
        if f != c:
            fold.append([cp, [ord(x) for x in f]])
json.dump({'python': sys.version.split()[0], 'unicode': unicodedata.unidata_version, 'fold': fold}, sys.stdout)
