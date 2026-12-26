import { session } from 'electron';
import { TransferError, type SyncTransport, type SyncIdentity } from 'img-upload-kit/electron/main';

export function syncClient(destination: string): SyncTransport {
  const request = async (job: SyncIdentity, bytes?: Uint8Array) => {
    const response = await session.defaultSession.fetch(destination + '/jobs/' + job.jobId, {
      method: bytes ? 'PUT' : 'GET', signal: job.signal, redirect: 'error',
      headers: { 'x-image-digest': job.digest, ...(bytes && 'type' in job ? { 'content-type': String(job.type) } : {}) },
      body: bytes ? new Uint8Array(bytes) : undefined,
    });
    if (response.status === 401) throw new TransferError('auth');
    if (response.status === 429) throw new TransferError('retry', Number(response.headers.get('retry-after') || 1) * 1000);
    return response;
  };
  return {
    destination,
    async send(job) {
      const response = await request(job, job.bytes);
      if (!response.ok) throw new Error('Check receipt');
      return response.json();
    },
    async lookup(job) {
      const response = await request(job);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('Receipt unavailable');
      return response.json();
    },
  };
}
