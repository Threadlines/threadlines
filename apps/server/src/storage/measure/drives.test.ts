import { describe, expect, it } from "vite-plus/test";

import {
  chooseLinuxMounts,
  isMacRealDisk,
  isMacUserVolume,
  parseLinuxMounts,
  parseMacMounts,
  parseWindowsVolumes,
} from "./drives.ts";

describe("Mac volumes", () => {
  it("keeps the writable local volumes Finder shows", () => {
    const mounts = parseMacMounts(
      [
        "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
        "devfs on /dev (devfs, local, nobrowse)",
        "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)",
        "/dev/disk3s3 on /Volumes/Recovery (apfs, local, journaled, nobrowse)",
        "/dev/disk5s1 on /Volumes/Work (old) on disk (apfs, local, nodev, nosuid, journaled, noowners)",
        "/dev/disk6s2 on /Volumes/Installer (hfs, local, nodev, nosuid, read-only, noowners, quarantine)",
        "//will@nas/media on /Volumes/media (smbfs, nodev, nosuid, mounted by will)",
        "map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)",
      ].join("\n"),
    );
    expect(mounts).toHaveLength(8);
    expect(mounts.filter(isMacUserVolume).map((mount) => mount.path)).toEqual([
      "/Volumes/Work (old) on disk",
    ]);
  });

  it("tells a disk from a disk image", () => {
    const info = (bus: string, content: string) =>
      `<dict>\n\t<key>BusProtocol</key>\n\t<string>${bus}</string>\n\t<key>Content</key>\n\t<string>${content}</string>\n</dict>`;
    expect(isMacRealDisk(info("USB", "Apple_APFS_Volume"))).toBe(true);
    expect(isMacRealDisk(info("Disk Image", "Apple_HFS"))).toBe(false);
    expect(isMacRealDisk(info("PCI-Express", "EFI"))).toBe(false);
    expect(isMacRealDisk("")).toBe(false);
  });
});

describe("Linux mounts", () => {
  const choose = (home: string, lines: ReadonlyArray<string>) => {
    const { main, others } = chooseLinuxMounts(parseLinuxMounts(lines.join("\n")), home);
    return { main: main?.path, others: others.map((mount) => mount.path) };
  };

  it("keeps real writable disks, each once", () => {
    expect(
      choose("/home/will", [
        "22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw",
        "23 22 0:21 / /proc rw,nosuid - proc proc rw",
        "24 22 0:22 / /run rw - tmpfs tmpfs rw",
        "25 22 8:1 / /boot/efi rw - vfat /dev/sda1 rw",
        "26 22 8:17 / /mnt/big\\040disk rw master:2 shared:9 - ext4 /dev/sdb1 rw",
        "27 22 8:17 / /srv/again rw - ext4 /dev/sdb1 rw",
        "28 22 8:33 / /mnt/readonly ro - ext4 /dev/sdc1 rw",
        "29 22 7:1 / /snap/core/1 ro - squashfs /dev/loop1 ro",
        "30 22 0:50 / /mnt/nas rw - nfs4 nas:/export rw",
        "31 22 8:2 /var/data /mnt/bound rw - ext4 /dev/sda2 rw",
      ]),
    ).toEqual({ main: "/", others: ["/mnt/big disk"] });
  });

  it("finds a home folder on its own volume, and shares a pool or a btrfs disk", () => {
    expect(
      choose("/home/will", [
        "22 1 0:30 /@ / rw - btrfs /dev/nvme0n1p2 rw,subvol=/@",
        "23 22 0:30 /@home /home rw - btrfs /dev/nvme0n1p2 rw,subvol=/@home",
        "24 22 0:41 / /tank rw - zfs tank rw",
        "25 22 0:42 / /tank/media rw - zfs tank/media rw",
      ]),
    ).toEqual({ main: "/home", others: ["/tank"] });
  });

  it("reads a container, whose root is not a disk", () => {
    expect(
      choose("/root", [
        "600 500 0:55 / / rw,relatime - overlay overlay rw,lowerdir=/a",
        "601 600 254:1 /docker/containers/x/hosts /etc/hosts rw - ext4 /dev/vda1 rw",
      ]),
    ).toEqual({ main: "/", others: [] });
  });
});

describe("Windows volumes", () => {
  it("reads one drive a line", () => {
    expect(parseWindowsVolumes("C:\\|NTFS\r\nd:\\|ReFS\r\n\r\nnoise\r\n")).toEqual([
      { root: "C:\\", format: "NTFS" },
      { root: "D:\\", format: "ReFS" },
    ]);
  });
});
