// A stand-in for the bundle's QR encoder: a fixed 21 by 21 pattern that no phone can read.
module.exports = function FakeCode() {
  this.addData = () => {}
  this.make = () => {}
  this.getModuleCount = () => 21
  this.isDark = (row, col) => (row + col) % 2 === 0
}
