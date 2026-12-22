import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
const exec = promisify(execFile);

export async function attachImage(image, mount) {
  const { stdout } = await exec('hdiutil', ['attach', '-nobrowse', '-mountpoint', mount, image]);
  const device = stdout.match(/^(\/dev\/disk[0-9]+)\s/m)?.[1];
  if (!device) throw Error(`Missing image device in hdiutil attach output: ${stdout}`);
  return device;
}

// A busy detach can unmount the volume before releasing the image device.
// Retry only EBUSY, using the original device even after the mountpoint is gone.
export async function detachImage(device) {
  for (let attempt = 1; ; attempt++) {
    try {
      await exec('hdiutil', ['detach', device]);
      return;
    } catch (error) {
      if (error.code !== 16 || attempt === 5) throw error;
      console.error(`Test disk image busy; waiting to detach (${attempt}/5): ${device}`);
      await setTimeout(1000);
    }
  }
}
