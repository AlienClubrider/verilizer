// Minimal client for floci's AWS APIs (RDS, SQS, SNS, S3). floci routes by the credential scope and does not check
// signatures, so plain requests with a dummy Authorization header work; no AWS SDK needed.
export const ACCOUNT = '000000000000';
export const REGION = 'us-east-1';

const auth = (service: string) => `AWS4-HMAC-SHA256 Credential=test/20260101/${REGION}/${service}/aws4_request, SignedHeaders=host, Signature=verilizer`;

export function xmlText(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? decodeXml(m[1]) : undefined;
}

export function decodeXml(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
}

export class FlociError extends Error {}

export class Floci {
  constructor(readonly endpoint: string) {}

  async healthy(): Promise<boolean> {
    try { return (await fetch(`${this.endpoint}/_floci/health`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
  }

  private async query(service: string, params: Record<string, string>): Promise<string> {
    const res = await fetch(`${this.endpoint}/`, {
      method: 'POST',
      headers: { authorization: auth(service), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    if (!res.ok) throw new FlociError(`floci ${service} ${params.Action} failed: ${xmlText(text, 'Message') ?? text.slice(0, 200)}`);
    return text;
  }

  async sqs<T = any>(action: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.endpoint}/`, {
      method: 'POST',
      headers: { authorization: auth('sqs'), 'content-type': 'application/x-amz-json-1.0', 'x-amz-target': `AmazonSQS.${action}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    if (!res.ok) throw new FlociError(`floci sqs ${action} failed: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  // --- RDS (real Postgres in a container floci starts) ---
  async createPostgres(id: string, dbName: string, user: string, password: string): Promise<void> {
    await this.query('rds', {
      Action: 'CreateDBInstance', Version: '2014-10-31', DBInstanceIdentifier: id, Engine: 'postgres', DBInstanceClass: 'db.t3.micro',
      MasterUsername: user, MasterUserPassword: password, DBName: dbName, AllocatedStorage: '20',
    });
  }

  async describeDb(id: string): Promise<{ status: string; address?: string; port?: number }> {
    const xml = await this.query('rds', { Action: 'DescribeDBInstances', Version: '2014-10-31', DBInstanceIdentifier: id });
    const port = xmlText(xml, 'Port');
    return { status: xmlText(xml, 'DBInstanceStatus') ?? 'unknown', address: xmlText(xml, 'Address'), port: port ? Number(port) : undefined };
  }

  async waitDb(id: string, timeoutMs = 120000): Promise<{ address?: string; port?: number }> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const d = await this.describeDb(id);
      if (d.status === 'available') return d;
      if (/fail|incompatible|deleting/.test(d.status)) throw new FlociError(`floci database ${id} is ${d.status}`);
      if (Date.now() > end) throw new FlociError(`floci database ${id} was not ready after ${Math.round(timeoutMs / 1000)} s (status ${d.status})`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async deleteDb(id: string): Promise<void> {
    try { await this.query('rds', { Action: 'DeleteDBInstance', Version: '2014-10-31', DBInstanceIdentifier: id, SkipFinalSnapshot: 'true' }); } catch { /* gone */ }
  }

  // --- SQS ---
  async createQueue(name: string): Promise<string> {
    return (await this.sqs<{ QueueUrl: string }>('CreateQueue', { QueueName: name })).QueueUrl;
  }

  async purgeQueue(url: string): Promise<void> {
    await this.sqs('PurgeQueue', { QueueUrl: url });
  }

  async depth(url: string): Promise<number> {
    const r = await this.sqs<{ Attributes?: Record<string, string> }>('GetQueueAttributes', { QueueUrl: url, AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'] });
    return Number(r.Attributes?.ApproximateNumberOfMessages ?? 0) + Number(r.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0);
  }

  // --- SNS ---
  async createTopic(name: string): Promise<string> {
    return xmlText(await this.query('sns', { Action: 'CreateTopic', Version: '2010-03-31', Name: name }), 'TopicArn')!;
  }

  async subscribeQueue(topicArn: string, queueArn: string): Promise<void> {
    await this.query('sns', {
      Action: 'Subscribe', Version: '2010-03-31', TopicArn: topicArn, Protocol: 'sqs', Endpoint: queueArn,
      'Attributes.entry.1.key': 'RawMessageDelivery', 'Attributes.entry.1.value': 'true',
    });
  }

  // --- S3 ---
  private async s3(method: string, path: string, body?: string): Promise<Response> {
    return fetch(`${this.endpoint}${path}`, { method, headers: { authorization: auth('s3') }, body, signal: AbortSignal.timeout(30000) });
  }

  async createBucket(name: string): Promise<void> {
    const r = await this.s3('PUT', `/${name}`);
    if (!r.ok && r.status !== 409) throw new FlociError(`floci s3 could not create bucket ${name} (HTTP ${r.status})`);
  }

  async emptyBucket(name: string): Promise<void> {
    const xml = await (await this.s3('GET', `/${name}?list-type=2`)).text();
    for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) await this.s3('DELETE', `/${name}/${encodeURI(decodeXml(m[1]))}`);
  }
}

export const queueArn = (name: string) => `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`;
export const topicArn = (name: string) => `arn:aws:sns:${REGION}:${ACCOUNT}:${name}`;
