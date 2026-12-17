// The audio engine expects the same source string as Vite's ?raw import.
module.exports = (source) => 'export default ' + JSON.stringify(source)
