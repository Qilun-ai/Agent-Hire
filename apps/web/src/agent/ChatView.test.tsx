import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/preact";
import { ChatView } from "./ChatView";
import type { AgentApi } from "./agentApi";

/** Lets the composer's short wait for a new chat's event stream pass. */
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 200)); });

/** An agent whose send takes as long as the test wants, like a busy backend. */
function slowAgent() {
  const sent: string[] = [];
  let release: (() => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  const agent = {
    status: async () => ({ llm: { configured: true, provider: "test", model: "m" }, schedules: 0 }),
    sessions: async () => [],
    schedules: async () => [],
    transcript: async () => ({ id: "s1", title: "", seq: 0, running: false, items: [] }),
    streamHost: () => () => {},
    streamSession: () => () => {},
    createSession: async () => "s1",
    send: (_id: string, text: string) => {
      sent.push(text);
      return new Promise<{ accepted: boolean }>((resolve, reject) => {
        release = () => resolve({ accepted: true });
        fail = reject;
      });
    },
  } as unknown as AgentApi;
  return { agent, sent, release: () => release?.(), fail: (error: Error) => fail?.(error) };
}

async function openComposer() {
  const fake = slowAgent();
  const view = render(<ChatView agent={fake.agent} onOpenSettings={() => {}} />);
  const box = view.container.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {});
  return { ...fake, view, box };
}

afterEach(cleanup);

describe("ChatView composer", () => {
  it("sends once when Enter is pressed again while the first send is in flight", async () => {
    const { sent, release, box } = await openComposer();
    fireEvent.input(box, { target: { value: "find rust jobs" } });
    await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });
    expect(box.value).toBe("");
    await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });
    await settle();
    await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });
    await act(async () => { release(); });
    expect(sent).toEqual(["find rust jobs"]);
  });

  it("puts the message back when it could not be sent", async () => {
    const { fail, box, view } = await openComposer();
    fireEvent.input(box, { target: { value: "hello" } });
    await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });
    await settle();
    await act(async () => { fail(new Error("provider down")); });
    expect(box.value).toBe("hello");
    expect(view.container.textContent).toContain("provider down");
  });
});
