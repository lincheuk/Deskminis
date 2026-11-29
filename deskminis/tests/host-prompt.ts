/** 夹具和断言里记的是 Windows 上的系统提示。引擎按宿主给提示（src/minisd/agent/system-prompt.ts）：别的平台上身份段说 bash、
 *  命令安全段换成 bash 的那份、没有桥段落。onHost 把 Windows 的这几段换成这台宿主的，Windows 上原样返回。 */
import {
  BRIDGE_SECTION_FULL, BRIDGE_SECTION_MINIMAL, STABLE_IDENTITY, STABLE_IDENTITY_NO_TOOLS, WINDOWS_COMMAND_SAFETY,
  commandSafety, stableIdentity, stableIdentityNoTools,
} from '../src/minisd/agent/system-prompt';

export function onHost<T>(v: T, platform: string = process.platform): T {
  if (platform === 'win32') return v;
  const swap = (s: string): string => s
    .split(STABLE_IDENTITY + BRIDGE_SECTION_FULL).join(stableIdentity(platform))
    .split(STABLE_IDENTITY + BRIDGE_SECTION_MINIMAL).join(stableIdentity(platform))
    .split(STABLE_IDENTITY).join(stableIdentity(platform))
    .split(STABLE_IDENTITY_NO_TOOLS).join(stableIdentityNoTools(platform))
    .split(WINDOWS_COMMAND_SAFETY).join(commandSafety(platform));
  const walk = (x: unknown): unknown => typeof x === 'string' ? swap(x)
    : Array.isArray(x) ? x.map(walk)
      : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]))
        : x;
  return walk(v) as T;
}
