import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { listChats, readChat } from "../src/chatImport/readers.js";
import { makeStudio, seedTwoProjects, callRaw } from "./helpers.js";
import { createChatAdmin, importText } from "../src/chatImport/engine.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => { env = makeStudio(); });
afterEach(() => env.cleanup());

function setup() {
  const { s } = env;
  const { A, B, aClaude } = seedTwoProjects(s);
  const lines = fs.readFileSync(new URL("./fixtures/chats/claude.jsonl", import.meta.url), "utf8").split("\n");
  const text = JSON.parse(lines[0]).message.content;
  const image = JSON.parse(lines[6]).message.content[0].source.data;
  const path = JSON.parse(lines[4]).message.content[0].input.file_path;
  const chat = { id:"one", name:"Bean Counter", source:"claude", folder:"Bean Counter", updatedAt:"2026-11-02", bytes:1234 };
  const list = vi.fn(async () => [chat]);
  const read = vi.fn(async function* (id:string) {
    expect(id).toBe(chat.id);
    yield { kind:"user", text, offset:10 };
    yield { kind:"file", path, offset:100 };
    yield { kind:"image", mediaType:"image/png", data:image, offset:200 };
    yield { kind:"image", mediaType:"image/png", data:image, offset:300 };
    yield { kind:"skipped", offset:400 };
  });
  const admin = createChatAdmin({ list: list as any, read, size: async () => chat.bytes }).admin;
  const invoke = async (method:string, p = {}, project_id=A.id):Promise<any> =>
    admin[method](s, { ...p, project_id });
  return { invoke, list, read, text, path, B, A, aClaude, s };
}

it("lists only on request, keeps previews transient and binds consent to this project", async () => {
  const { invoke, list, read, B, aClaude, s } = setup();
  const changes = () => s.db.get("SELECT total_changes() n");
  const before = changes();
  expect(list).not.toHaveBeenCalled();
  const [chat] = await invoke("chats.list");
  expect(read).not.toHaveBeenCalled();
  await expect(invoke("chats.preview",{id:"../bad"})).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  const preview = await invoke("chats.preview",{id:chat.id});
  expect(preview).toMatchObject({ messages:1, files:1, skipped:1 });
  expect(preview.images).toHaveLength(1);
  expect(await invoke("chats.image",{preview_id:preview.id,image:preview.images[0]})).toMatch(/^data:image\/png;base64,/);
  await expect(invoke("chats.image",{preview_id:preview.id,image:preview.images[0]},B.id)).rejects.toThrow();
  const next = await invoke("chats.preview",{id:chat.id});
  await expect(invoke("imports.start",{preview_id:preview.id})).rejects.toThrow();
  expect(changes()).toEqual(before);
  await expect(invoke("imports.start",{preview_id:preview.id}, B.id)).rejects.toThrow();
  await expect(invoke("imports.start",{preview_id:next.id,images:["fake"]})).rejects.toThrow();
  expect(() => callRaw(s,aClaude,"chats.list")).toThrow();
});

it("stops after a committed part and rejects changed input before saving more",async()=>{
  const {invoke,read,s,text,A}=setup();
  let changed=false;
  read.mockImplementation(async function*(){
    for(let i=0;i<260;i++) {
      if(i===128 && read.mock.calls.length===2) {
        await invoke("imports.stop",{id:s.db.get<any>("SELECT id FROM chat_imports")!.id});
      }
      yield {kind:"user",text:changed && i===129?"changed":text,offset:i};
    }
  });
  await invoke("chats.list");
  const preview=await invoke("chats.preview",{id:"one"});
  const {id}=await invoke("imports.start",{preview_id:preview.id});
  const check=(status:string,completed:number)=>vi.waitFor(async()=>expect(await invoke("imports.get",{id})).toMatchObject({status,completed}));
  await check("paused",1);
  changed=true;
  await invoke("imports.continue",{id});
  await check("changed",1);
  changed=false;
  await invoke("imports.continue",{id});
  await check("done",3);
  expect([...importText(s,A.id,id)]).toHaveLength(260);
});

it("imports both JSONL samples through the real readers without saving list data",async()=>{
  const {s,dir}=env;
  const {A}=seedTwoProjects(s);
  const roots={claude:path.join(dir,".claude"),codex:path.join(dir,".codex")};
  function copy(name:string,file:string){
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.copyFileSync(new URL("./fixtures/chats/"+name+".jsonl",import.meta.url),file);
  }
  copy("claude",path.join(roots.claude,"projects","beans","a.jsonl"));
  copy("codex",path.join(roots.codex,"sessions","2026","11","03","rollout-x-22222222-2222-7222-8222-222222222222.jsonl"));
  copy("codex-session_index",path.join(roots.codex,"session_index.jsonl"));
  const admin=createChatAdmin({list:()=>listChats(roots),read:(id,endByte,fromByte)=>readChat(id,{roots,endByte,fromByte}),size:async()=>null}).admin;
  const run=async(method:string,p={}):Promise<any>=>admin[method](s,{project_id:A.id,...p});
  const chats=await run("chats.list");
  expect(chats).toHaveLength(2);
  for(const chat of chats){
    const preview=await run("chats.preview",{id:chat.id});
    expect(preview.messages).toBe(chat.source==="claude"?5:2);
    const {id}=await run("imports.start",{preview_id:preview.id,images:preview.images});
    await vi.waitFor(async()=>expect((await run("imports.get",{id})).status).toBe("done"));
    const dialogue=JSON.stringify([...importText(s,A.id,id)]);
    expect(dialogue).not.toMatch(/hunter2|private thinking|environment_context|Bean Counter button/);
    expect(dialogue).toContain("button");
    if(chat===chats[0]) await run("chats.list");
  }
});

it.each([true,false])("resumes without duplicate events, images selected %s", async selected => {
  const { invoke, A, B, s, text, path } = setup();
  const [chat] = await invoke("chats.list");
  const preview = await invoke("chats.preview",{id:chat.id});
  const args = { preview_id:preview.id, images:selected ? preview.images : [] };
  const { id } = await invoke("imports.start",args);
  await invoke("imports.stop",{id});
  await expect(invoke("imports.start",args)).rejects.toThrow();
  await expect(invoke("imports.get",{id},B.id)).rejects.toThrow();
  await vi.waitFor(async () => expect((await invoke("imports.get",{id})).status).toBe("paused"));
  await invoke("imports.continue",{id});
  await vi.waitFor(async () => expect((await invoke("imports.get",{id})).status).toBe("done"));
  expect([...importText(s,A.id,id)]).toEqual([{kind:"user",text}]);
  expect(() => [...importText(s,B.id,id)]).toThrow();
  expect((await invoke("imports.get",{id})).files).toEqual([path]);
  expect(s.db.all("SELECT project_id FROM artifacts")).toEqual(selected ? [{project_id:A.id}] : []);
});
