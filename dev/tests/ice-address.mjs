import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
// A UDP connect selects the default IPv4 route without sending a datagram.
// Interface enumeration can prefer an idle Wi-Fi link over active Ethernet.
export async function localIceAddress() {
  const socket = createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(9, '192.0.2.1', resolve);
    });
    const address = socket.address().address;
    if (
      !Object.values(networkInterfaces())
        .flat()
        .some(
          (i) =>
            i.family === 'IPv4' &&
            !i.internal &&
            i.address === address &&
            !address.startsWith('169.254.'),
        )
    )
      throw Error('A real default IPv4 interface is required for local ICE');
    return address;
  } finally {
    socket.close();
  }
}
