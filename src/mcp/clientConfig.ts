import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpStdioServer } from "../runtime/mcpClientConfig.js";

export async function selfTest(cmd: McpStdioServer, port: number) {
  const start = Date.now();
  const client = new Client({name:"接入自检", version:"1"});
  const transport = new StdioClientTransport({...cmd, args:[...cmd.args,"--port",String(port)], stderr:"pipe"});
  let stderr = "";
  transport.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-2048); });
  try {
    await client.connect(transport, {timeout:10000});
    const {tools} = await client.listTools({}, {timeout:10000});
    const server = client.getServerVersion()!;
    return {ok:true, latencyMs:Date.now()-start, serverName:server.name, serverVersion:server.version, toolCount:tools.length, tools:tools.map(t=>t.name)};
  } catch (error) {
    return {ok:false, latencyMs:Date.now()-start, serverName:"", serverVersion:"", toolCount:0, tools:[], error:String(error), stderr};
  } finally {
    await transport.close();
  }
}
