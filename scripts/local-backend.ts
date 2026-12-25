import { execFile } from "child_process";
import http from "http";
import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import Rollbar from "rollbar";
import { ApiKeyDao } from "../lambda/dao/apiKeyDao";
import { FreeUserDao } from "../lambda/dao/freeUserDao";
import { UserDao } from "../lambda/dao/userDao";
import { ApiV1_createProgram } from "../lambda/utils/apiv1";
import { LogUtil } from "../lambda/utils/log";
import { PushSync_register } from "../lambda/utils/pushSync";
import { localapiport } from "../src/localdomain";
import { buildMockDi } from "../test/utils/mockDi";

const EMAIL = "test@example.com";
const PASSWORD = "password";
const API_KEY = "lftsk_local";
const ADB_TOKEN = "adb";
const ADB_RECEIVER = "com.liftosaur.www.twa/.push.LocalPushReceiver";
const PROGRAM = `# Week 1
## Day 1
Squat / 3x5 100lb / progress: lp(5lb)
Bench Press / 3x5 80lb / progress: lp(5lb)
## Day 2
Deadlift / 1x5 150lb / progress: lp(5lb)
Overhead Press / 3x5 60lb / progress: lp(5lb)`;
const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? localapiport);
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

type IHandler = (event: APIGatewayProxyEvent, context: unknown) => Promise<APIGatewayProxyResult>;

async function buildEvent(req: http.IncomingMessage): Promise<APIGatewayProxyEvent> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  return {
    body: Buffer.concat(chunks).toString("utf8"),
    headers: req.headers,
    httpMethod: req.method ?? "GET",
    isBase64Encoded: false,
    path: url.pathname,
    queryStringParameters: Object.fromEntries(url.searchParams),
    requestContext: {},
  } as unknown as APIGatewayProxyEvent;
}

// The session cookie is scoped to .liftosaur.com, so a client that connects to localhost or an IP would drop it.
function cookieForHost(cookie: string, host: string): string {
  return host.split(":")[0].endsWith(".liftosaur.com") ? cookie : cookie.replace(/;\s*Domain=[^;]*/i, "");
}

function sendPushOverAdb(message: string): void {
  const data: Record<string, string> = JSON.parse(JSON.parse(message).GCM).fcmV1Message.message.data;
  const extras = Object.entries(data).flatMap(([key, value]) => ["--es", key, value]);
  execFile("adb", ["shell", "am", "broadcast", "-n", ADB_RECEIVER, ...extras], (error, _stdout, stderr) => {
    const reason = error && "code" in error && error.code === "ENOENT" ? "adb is not installed" : stderr.trim();
    console.log(error ? `push not sent: ${reason}` : `push sent over adb: ${JSON.stringify(data)}`);
  });
}

async function createTestAccount(handler: IHandler, di: ReturnType<typeof buildMockDi>): Promise<void> {
  const response = await handler(
    {
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
      headers: {},
      httpMethod: "POST",
      path: "/api/signup/email",
      queryStringParameters: {},
    } as unknown as APIGatewayProxyEvent,
    {}
  );
  const userId = JSON.parse(response.body).user_id;
  await new FreeUserDao(di).create(userId, Date.now() + YEAR_MS, true);
  await new ApiKeyDao(di).bindKey(API_KEY, userId, "Local MCP");
  await PushSync_register(di, userId, { deviceId: "and_adb", platform: "android", token: ADB_TOKEN });

  const userDao = new UserDao(di);
  const user = await userDao.getLimitedById(userId);
  const program = await ApiV1_createProgram(userId, user!, "Test program", PROGRAM, "local", di);
  if (!program.success) {
    throw new Error(program.error.message);
  }
  const userWithProgram = await userDao.getLimitedById(userId);
  await userDao.applyStorageUpdateIfUnchanged(
    userWithProgram!,
    (old) => ({ ...old, currentProgramId: program.data.id }),
    "local",
    () => []
  );
}

async function main(): Promise<void> {
  // The backend creates its Rollbar client on import, with the production token.
  (Rollbar as unknown as { defaultOptions: { enabled: boolean } }).defaultOptions.enabled = false;
  Object.assign(globalThis, { __COMMIT_HASH__: "local", __FULL_COMMIT_HASH__: "local" });
  const { getRawHandler } = await import("../lambda/index");

  const di = buildMockDi(new LogUtil(), async (input) => {
    throw new Error(`The local backend makes no outside requests: ${input}`);
  });
  di.sns.onPublish = async (endpointArn) => {
    if (endpointArn.endsWith(`/${ADB_TOKEN}`)) {
      sendPushOverAdb(di.sns.published[di.sns.published.length - 1].message);
    }
  };
  const handler = getRawHandler(() => di) as unknown as IHandler;
  await createTestAccount(handler, di);

  const server = http.createServer(async (req, res) => {
    try {
      const result = await handler(await buildEvent(req), { getRemainingTimeInMillis: () => 10000 });
      res.statusCode = result.statusCode;
      for (const [name, value] of Object.entries(result.headers ?? {})) {
        const text = String(value);
        res.setHeader(name, name.toLowerCase() === "set-cookie" ? cookieForHost(text, req.headers.host ?? "") : text);
      }
      res.end(result.isBase64Encoded ? Buffer.from(result.body, "base64") : result.body);
    } catch (e) {
      console.error(e);
      res.statusCode = 500;
      res.end();
    }
  });
  server.listen(PORT, HOST, () => {
    console.log(`Local backend: http://${HOST}:${PORT}. Data lives in memory and is gone after a restart.`);
    console.log(`App sign-in:   ${EMAIL} / ${PASSWORD}`);
    console.log(`MCP:           http://${HOST}:${PORT}/mcp with "Authorization: Bearer ${API_KEY}"`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
