const fs = require('fs')

// Windows has no POSIX modes (Node changes only the write bit there): the folder's ACL guards the
// files, so a mode is checked only elsewhere, and both sides read null on Windows
const WINDOWS = process.platform === 'win32'

const modeOf = (file) => (WINDOWS ? null : fs.statSync(file).mode & 0o777)
const posix = (mode) => (WINDOWS ? null : mode)

module.exports = { modeOf, posix }
