// Single-account, loopback-only integration fixture. Supply a trusted localhost TLS certificate.
import { createServer } from 'node:https';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const { Request, Response, Headers } = globalThis;
import { createMemoryStorageAdapter } from 'img-upload-kit/storage';
import { createImageUploader } from 'img-upload-kit/server';
import { createMultipartUploadHandler, createResumableUploadHandler, createUploadHttpHandler } from 'img-upload-kit/server/handler';

const root = resolve(process.env.IUK_RECEIPTS ?? 'demo-receipts');
const origin = 'https://127.0.0.1:9443';
const appOrigin = 'iuk-app://desktop';
const token = process.env.IUK_DEMO_TOKEN;
if (!token || token.length < 24) throw new Error('Set a random IUK_DEMO_TOKEN of at least 24 characters');
await mkdir(root,{recursive:true});
const storage = createMemoryStorageAdapter({baseUrl:origin + '/media'});
const grants = new Map();
storage.createPresignedUpload = async ({bucket,path,contentType}) => {
  const grant = randomUUID();
  grants.set(grant,{bucket,path,contentType,expires:Date.now()+60000});
  return { url:origin+'/put/'+grant, method:'PUT', headers:{'content-type':contentType} };
};
const uploader = createImageUploader({storage, includeBlurHash:true});
const common = { uploader, getSubject:()=> 'demo', allowedOrigins:[appOrigin] };
const routes = {
  '/upload': createUploadHttpHandler({...common,presigned:{secret:randomUUID()},allowClientOverrides:{format:true,quality:true}}),
  '/chunks': createResumableUploadHandler(common),
  '/parts': createMultipartUploadHandler({...common,storage:createMemoryStorageAdapter(),imageUploader:uploader}),
};

let drop = process.env.IUK_DROP_REPLY === '1';
const objectKey = /^[a-f0-9-]{36}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function receipt(req,id,bytes) {
  const file = join(root,id);
  const digest = req.headers['x-image-digest'];
  if (!objectKey.test(id) || !/^[a-f0-9]{64}$/.test(digest ?? '')) return new Response(null,{status:400});
  const result = () => Response.json({url:origin+'/saved/'+id});
  try {
    const saved = await readFile(file);
    return hash(saved) === digest ? result() : new Response(null,{status:409});
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (req.method === 'GET') return new Response(null,{status:404});
  if (req.method !== 'PUT' || hash(bytes) !== digest) return new Response(null,{status:400});
  // Validate through the kit before committing the exact optimized bytes.
  const type = req.headers['content-type'];
  const check = createImageUploader({ storage:createMemoryStorageAdapter() });
  await check.uploadImage({buffer:bytes,type});
  const temp = file + '.' + randomUUID();
  try {
    await writeFile(temp,bytes,{flag:'wx',flush:true});
    await rename(temp,file);
  } finally { await rm(temp,{force:true}); }
  if (drop) { drop = false; req.socket.destroy(); }
  return result();
}
const pending = new Map();
async function route(req,bytes) {
  const url = new URL(req.url,origin);
  const [,prefix,id,...parts] = url.pathname.split('/');
  if (url.origin !== origin || req.headers.authorization !== 'Bearer ' + token)
    return new Response(null,{status:401});
  if (prefix === 'jobs') {
    const prev = pending.get(id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => receipt(req,id,bytes));
    pending.set(id,next);
    try { return await next; } finally { if (pending.get(id) === next) pending.delete(id); }
  }
  if (prefix === 'saved' && objectKey.test(id)) {
    return new Response(await readFile(join(root,id)),{headers:{'content-type':'image/webp'}});
  }
  if (prefix === 'media') {
    const obj = storage.getObject(id,parts.join('/'));
    if (obj) return new Response(obj.data,{headers:{'content-type':obj.contentType}});
  }
  if (prefix === 'put' && req.method === 'PUT') {
    const grant = grants.get(id);
    grants.delete(id);
    if (!grant || Date.now() > grant.expires) return new Response(null,{status:403});
    await storage.putPresigned(grant.bucket,grant.path,bytes,grant.contentType);
    return new Response(null,{status:204});
  }
  const handler = Object.hasOwn(routes,url.pathname) && routes[url.pathname][req.method];
  if (!handler) return new Response(null,{status:404});
  const headers = new Headers(req.headers);
  return handler(new Request(url,{method:req.method,headers,body:bytes.length ? bytes : undefined}));
}

const tls = {key:await readFile(process.env.IUK_TLS_KEY),cert:await readFile(process.env.IUK_TLS_CERT)};
const server = createServer(tls,async (req,res) => {
  try {
    if (req.headers.origin && req.headers.origin !== appOrigin) { res.writeHead(403).end(); return; }
    res.setHeader('Access-Control-Allow-Origin',appOrigin);
    res.setHeader('Access-Control-Allow-Methods','POST, PUT, PATCH, GET, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','authorization, content-type, x-chunk-sha256, x-image-digest');
    res.setHeader('X-Content-Type-Options','nosniff');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const buffers = [];
    let total = 0;
    for await (const buf of req) {
      total += buf.length;
      if (total > 12 * 1024 ** 2) { res.writeHead(413).end(); return; }
      buffers.push(buf);
    }
    const reply = await route(req,Buffer.concat(buffers));
    res.writeHead(reply.status,Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  } catch { res.writeHead(400).end(); }
}).listen(9443,'127.0.0.1',()=> {
  console.log('Test server ready at ' + origin);
  process.send?.('ready');
});
process.on('disconnect', () => server.close());
