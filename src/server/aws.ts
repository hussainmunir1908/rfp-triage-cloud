import {
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { TriageReport } from "@/lib/types";
import type {
  BlobStore,
  JobQueue,
  JobRecord,
  JobStore,
  QueueMessage,
  UploadPayload,
} from "./types";

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set.`);
  return v;
}

const region = () => process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "eu-north-1";

/* ---------------- DynamoDB ---------------- */

export class DynamoJobStore implements JobStore {
  private readonly doc: DynamoDBDocumentClient;
  constructor(
    private readonly table: string,
    client = new DynamoDBClient({ region: region() }),
  ) {
    this.doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  async create(job: JobRecord): Promise<void> {
    try {
      await this.doc.send(
        new PutCommand({ TableName: this.table, Item: job, ConditionExpression: "attribute_not_exists(jobId)" }),
      );
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return; // already there: idempotent
      throw err;
    }
  }

  async get(jobId: string): Promise<JobRecord | null> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { jobId } }));
    return (res.Item as JobRecord | undefined) ?? null;
  }

  async claim(jobId: string, workerId: string, now: number): Promise<JobRecord | null> {
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { jobId },
          ConditionExpression: "attribute_exists(jobId) AND #s <> :done AND #s <> :failed",
          UpdateExpression:
            "SET #s = :processing, attempts = if_not_exists(attempts, :zero) + :one, workerId = :w, " +
            "startedAt = if_not_exists(startedAt, :now), updatedAt = :now REMOVE #err, errorKind",
          ExpressionAttributeNames: { "#s": "status", "#err": "error" },
          ExpressionAttributeValues: {
            ":done": "done",
            ":failed": "failed",
            ":processing": "processing",
            ":zero": 0,
            ":one": 1,
            ":w": workerId,
            ":now": now,
          },
          ReturnValues: "ALL_NEW",
        }),
      );
      return res.Attributes as JobRecord;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return null;
      throw err;
    }
  }

  async patch(jobId: string, patch: Partial<JobRecord>): Promise<void> {
    const entries = Object.entries(patch).filter(([k, v]) => k !== "jobId" && v !== undefined);
    if (entries.length === 0) return;
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const sets = entries.map(([k, v], i) => {
      names[`#k${i}`] = k;
      values[`:v${i}`] = v;
      return `#k${i} = :v${i}`;
    });
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { jobId },
        UpdateExpression: `SET ${sets.join(", ")}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  }
}

/* ---------------- S3 ---------------- */

export class S3BlobStore implements BlobStore {
  constructor(
    private readonly bucket: string,
    private readonly s3 = new S3Client({ region: region() }),
  ) {}

  private async put(key: string, body: unknown): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: JSON.stringify(body),
        ContentType: "application/json",
      }),
    );
  }

  private async read<T>(key: string): Promise<T | null> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return JSON.parse((await res.Body?.transformToString()) ?? "null") as T;
    } catch (err) {
      if (err instanceof NoSuchKey || (err as { name?: string }).name === "NoSuchKey") return null;
      throw err;
    }
  }

  putUpload(jobId: string, upload: UploadPayload) {
    return this.put(`uploads/${jobId}.json`, upload);
  }
  getUpload(jobId: string) {
    return this.read<UploadPayload>(`uploads/${jobId}.json`);
  }
  putReport(jobId: string, report: TriageReport) {
    return this.put(`results/${jobId}.json`, report);
  }
  getReport(jobId: string) {
    return this.read<TriageReport>(`results/${jobId}.json`);
  }
  getCached(docKey: string) {
    return this.read<TriageReport>(`cache/${docKey}.json`);
  }
  putCached(docKey: string, report: TriageReport) {
    return this.put(`cache/${docKey}.json`, report);
  }
}

/* ---------------- SQS ---------------- */

export class SqsJobQueue implements JobQueue {
  constructor(
    private readonly queueUrl: string,
    private readonly sqs = new SQSClient({ region: region() }),
  ) {}

  async receive(max: number, waitSeconds: number): Promise<QueueMessage[]> {
    const res = await this.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: this.queueUrl,
        MaxNumberOfMessages: max,
        WaitTimeSeconds: waitSeconds,
        MessageSystemAttributeNames: ["ApproximateReceiveCount"],
      }),
    );
    return (res.Messages ?? []).map((m) => ({
      id: m.MessageId ?? "",
      receipt: m.ReceiptHandle ?? "",
      body: m.Body ?? "",
      receiveCount: Number(m.Attributes?.ApproximateReceiveCount ?? 1),
    }));
  }

  async delete(msg: QueueMessage): Promise<void> {
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: msg.receipt }));
  }

  async setVisibility(msg: QueueMessage, seconds: number): Promise<void> {
    await this.sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.queueUrl,
        ReceiptHandle: msg.receipt,
        VisibilityTimeout: seconds,
      }),
    );
  }
}

/* ---------------- wiring ---------------- */

export interface Services {
  jobs: JobStore;
  blobs: BlobStore;
}

let cached: Services | null = null;

/** API-side services (the API never touches the queue; the S3 event notification does). */
export function getServices(): Services {
  cached ??= {
    jobs: new DynamoJobStore(requireEnv("JOBS_TABLE")),
    blobs: new S3BlobStore(requireEnv("UPLOAD_BUCKET")),
  };
  return cached;
}
