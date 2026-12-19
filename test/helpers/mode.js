const fs = require('fs')

// Windows has no POSIX modes (an ACL guards the files there), so both sides read null
const WINDOWS = process.platform === 'win32'

const modeOf = (file) => (WINDOWS ? null : fs.statSync(file).mode & 0o777)
const posix = (mode) => (WINDOWS ? null : mode)

module.exports = { modeOf, posix }
