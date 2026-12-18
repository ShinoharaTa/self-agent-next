// 口の unit を止める（docs/design/discord.md §6 の止め手。D2a）。`san discord off` で呼ぶ。
// unit を作るのは D3（Discord の口）と D9a（右腕）。在る時（LoadState=loaded）だけ `systemctl --user stop`、無ければ何もしない。
// 無効にする（disable）・動いているターンを止める（--stop-turns）は、unit が出来る D3・D9a で足す。
import { execCommand, type Exec } from "./scope.ts";
import { DOOR_UNITS, findSystemctl } from "./peer.ts";

export type DoorStop = { stopped: string[]; failed: string[] };
export type Doors = { stop(): Promise<DoorStop> };

export class SystemdDoors implements Doors {
  readonly #exec: Exec;
  readonly #systemctl: string | null;

  // systemctl は絶対パスで引く（peer.ts と同じ探し方）。無ければ在る unit も止められない（failed）
  constructor(exec: Exec = execCommand, systemctl: string | null = findSystemctl()) {
    this.#exec = exec;
    this.#systemctl = systemctl;
  }

  async stop(): Promise<DoorStop> {
    const out: DoorStop = { stopped: [], failed: [] };
    for (const unit of Object.keys(DOOR_UNITS)) {
      try {
        if (!this.#systemctl) throw new Error("systemctl が無い");
        const show = await this.#exec(this.#systemctl, ["--user", "show", "-p", "LoadState", "--value", "--", unit]);
        if (show.code !== 0 || show.stdout.trim() !== "loaded") continue;   // 無い（not-found）
        const r = await this.#exec(this.#systemctl, ["--user", "stop", "--", unit]);
        (r.code === 0 ? out.stopped : out.failed).push(unit);
      } catch {
        out.failed.push(unit);
      }
    }
    if (out.failed.length > 0) console.error(`discord: 口の unit を止められない: ${out.failed.join(" ")}`);
    return out;
  }
}
