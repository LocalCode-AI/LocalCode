// Stands in for sox or ffmpeg in the /voice tests: writes raw 16-bit 16 kHz mono samples of a quiet
// tone to stdout until it is stopped. No microphone is used. "fail" ends it at once with an error.
if (process.argv.includes('fail')) {
  process.stderr.write('no default audio device\n')
  process.exit(2)
}
let n = 0
const block = () => {
  const pcm = Buffer.alloc(3200)
  for (let i = 0; i < 1600; i++, n++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * n) / 16000) * 3000), i * 2)
  process.stdout.write(pcm)
}
block()
setInterval(block, 100)
