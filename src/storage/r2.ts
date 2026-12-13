import { createReadStream, createWriteStream, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { config, type Config } from "../config.js";
import type { StoredObject } from "../pipeline/usage.js";

type StorageConfig = Pick<
  Config,
  "STORAGE_ENDPOINT" | "STORAGE_REGION" | "STORAGE_ACCESS_KEY_ID" | "STORAGE_SECRET_ACCESS_KEY" | "STORAGE_FORCE_PATH_STYLE"
>;

export type S3ClientSettings = {
  region: string;
  endpoint: string;
  forcePathStyle: boolean;
  credentials: { accessKeyId: string; secretAccessKey: string };
};

/** S3Client settings for any S3-compatible store (R2, AWS S3, MinIO). */
export function s3ClientSettings(c: StorageConfig): S3ClientSettings {
  return {
    region: c.STORAGE_REGION,
    endpoint: c.STORAGE_ENDPOINT,
    forcePathStyle: c.STORAGE_FORCE_PATH_STYLE,
    credentials: { accessKeyId: c.STORAGE_ACCESS_KEY_ID, secretAccessKey: c.STORAGE_SECRET_ACCESS_KEY },
  };
}

let client: S3Client | undefined;

function s3(): S3Client {
  return (client ??= new S3Client(s3ClientSettings(config())));
}

export async function putFile(key: string, path: string, contentType: string): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: config().STORAGE_BUCKET,
      Key: key,
      Body: createReadStream(path),
      ContentLength: statSync(path).size,
      ContentType: contentType,
    }),
  );
}

export async function putText(key: string, body: string, contentType = "text/plain; charset=utf-8") {
  await s3().send(new PutObjectCommand({ Bucket: config().STORAGE_BUCKET, Key: key, Body: body, ContentType: contentType }));
}

/**
 * Writes `key` only when no object has it (If-None-Match: *); false when one already did.
 * The storage must support conditional PUT (R2 does); without it two starts at once with the same Idempotency-Key could both claim it.
 */
export async function putTextIfAbsent(key: string, body: string, contentType: string): Promise<boolean> {
  try {
    await s3().send(new PutObjectCommand({ Bucket: config().STORAGE_BUCKET, Key: key, Body: body, ContentType: contentType, IfNoneMatch: "*" }));
    return true;
  } catch (err) {
    // 412: the object exists; 409: another conditional write of the same key is in flight.
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 412 || status === 409) return false;
    throw err;
  }
}

export async function deleteObject(key: string): Promise<void> {
  await s3().send(new DeleteObjectCommand({ Bucket: config().STORAGE_BUCKET, Key: key }));
}

export async function getText(key: string): Promise<string | undefined> {
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: config().STORAGE_BUCKET, Key: key }));
    return await res.Body?.transformToString("utf-8");
  } catch (err: any) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return undefined;
    throw err;
  }
}

export async function downloadTo(key: string, path: string): Promise<void> {
  const res = await s3().send(new GetObjectCommand({ Bucket: config().STORAGE_BUCKET, Key: key }));
  await pipeline(res.Body as Readable, createWriteStream(path));
}

/** Short-lived URL; R2 serves Range requests so the browser can seek in long audio. */
export function presign(key: string, downloadName?: string, seconds = 600): Promise<string> {
  return getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: config().STORAGE_BUCKET,
      Key: key,
      ResponseContentDisposition: downloadName
        ? `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`
        : undefined,
    }),
    { expiresIn: seconds },
  );
}

/** One page of keys under `prefix` in key order; pass the returned cursor to continue. */
export async function listKeys(prefix: string, limit: number, cursor?: string): Promise<{ keys: string[]; cursor?: string }> {
  const page = await listObjects(prefix, limit, cursor);
  return { keys: page.objects.map((o) => o.key), cursor: page.cursor };
}

/** One page of objects under `prefix` in key order, with their sizes; pass the returned cursor to continue. */
export async function listObjects(prefix: string, limit: number, cursor?: string): Promise<{ objects: StoredObject[]; cursor?: string }> {
  const res = await s3().send(
    new ListObjectsV2Command({ Bucket: config().STORAGE_BUCKET, Prefix: prefix, MaxKeys: limit, ContinuationToken: cursor }),
  );
  return {
    objects: (res.Contents ?? []).flatMap((o) => (o.Key ? [{ key: o.Key, size: o.Size ?? 0 }] : [])),
    cursor: res.IsTruncated ? res.NextContinuationToken : undefined,
  };
}
