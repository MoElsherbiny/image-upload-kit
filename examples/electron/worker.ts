import { processDesktopImage, type WorkerJob } from 'img-upload-kit/electron/main';
process.parentPort.once('message', async ({ data }: { data: WorkerJob }) => {
  try { process.parentPort.postMessage({ image: await processDesktopImage(data) }); }
  catch { process.parentPort.postMessage({ error: 'PROCESSING_FAILED' }); }
});
