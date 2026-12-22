import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import { detachFromAppInstallDir } from "./detach-cwd.js";

describe("detachFromAppInstallDir", () => {
  test("detaches packaged Windows app when cwd is inside the install directory", () => {
    const chdirs: string[] = [];
    const target = detachFromAppInstallDir({
      platform: "win32",
      isPackaged: true,
      execPath: "D:\\releases\\zero-20261216-win-x64\\Zero.exe",
      cwd: () => "d:\\releases\\zero-20261216-win-x64\\resources",
      chdir: (dir) => { chdirs.push(dir); },
      fallbackDirs: () => ["C:\\Users\\WPS", "C:\\Temp"],
    });
    assert.equal(target, "C:\\Users\\WPS");
    assert.deepEqual(chdirs, ["C:\\Users\\WPS"]);
  });

  test("does nothing when cwd is already outside the install directory", () => {
    const chdirs: string[] = [];
    const target = detachFromAppInstallDir({
      platform: "win32",
      isPackaged: true,
      execPath: "D:\\releases\\studio-20261216-win-x64\\Code Studio.exe",
      cwd: () => "C:\\Users\\WPS\\projects",
      chdir: (dir) => { chdirs.push(dir); },
      fallbackDirs: () => ["C:\\Users\\WPS"],
    });
    assert.equal(target, null);
    assert.deepEqual(chdirs, []);
  });

  test("does nothing when unpackaged or on non-Windows platforms", () => {
    const chdirs: string[] = [];
    assert.equal(
      detachFromAppInstallDir({
        platform: "win32",
        isPackaged: false,
        execPath: "D:\\releases\\Zero.exe",
        cwd: () => "D:\\releases",
        chdir: (dir) => { chdirs.push(dir); },
      }),
      null,
    );
    assert.equal(
      detachFromAppInstallDir({
        platform: "linux",
        isPackaged: true,
        execPath: "/opt/studio/studio",
        cwd: () => "/opt/studio",
        chdir: (dir) => { chdirs.push(dir); },
      }),
      null,
    );
    assert.deepEqual(chdirs, []);
  });
});
