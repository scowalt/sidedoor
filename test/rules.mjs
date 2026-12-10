// Loads the extension in Chromium, checks that Chrome accepts every redirect rule, and that a
// password prompt marks an instance down. Every host but 127.0.0.1 fails to resolve, so it needs
// no live instances and runs on every push. Run: bun run test:rules
import { checkLoginWall, checkRulesCompile, launchExtension } from "./browser.mjs";

const { context, worker, id } = await launchExtension({
  args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
});
try {
  await checkRulesCompile(worker);
  await checkLoginWall(context, worker, id);
} finally {
  await context.close();
}
