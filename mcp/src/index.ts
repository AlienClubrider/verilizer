#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { httpApi } from "./api/client.js";
import { createServer } from "./server.js";

const server = createServer(httpApi());
await server.connect(new StdioServerTransport());
