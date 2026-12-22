import type { Storage, Sources } from './index.js';
export { createStorage } from './index.js';
export interface TransportHost {
  close(): Promise<void>;
}
export function attachTransport(
  port: MessagePort,
  options?: {
    storage?: Storage;
    seeding?: boolean;
    eagerCache?: boolean;
    iceServers?: RTCIceServer[];
    timeout?: number;
  },
): TransportHost;
