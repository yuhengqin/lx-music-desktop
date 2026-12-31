import Darwin
import Foundation
@testable import LXLibrary
import Testing

@Test("进程 HOME 与系统账户目录分离时，原库与数据卷前缀都不能放行")
func productionHomes() throws {
    var account = passwd()
    var found: UnsafeMutablePointer<passwd>?
    var bytes = [CChar](repeating: 0, count: 65536)
    let home = try bytes.withUnsafeMutableBufferPointer { buffer in
        try #require(getpwuid_r(getuid(), &account, buffer.baseAddress!, buffer.count, &found) == 0)
        return try #require(found.flatMap { String(validatingCString: $0.pointee.pw_dir) })
    }
    let homes = [home, NSHomeDirectory(), ProcessInfo.processInfo.environment["HOME"]].compactMap { $0 }
    // 仅对字符串做断言，不能以探测真实用户曲库的方式测试。
    for prefix in Set(homes) {
        let root = prefix + "/Library/Application Support/lx-music-desktop"
        for path in [root, root + "/LxDatas/lx.data.db", "/System/Volumes/Data" + root + "/Partitions"] {
            #expect(throws: LibraryError.protectedPath) { try LegacyPathGuard.excludeProduction(path) }
        }
        try LegacyPathGuard.excludeProduction(root + "-测试")
    }
}

@Test("保护旧版根目录及两层数据，拒绝不存在末级的符号链接穿透")
func protectedDestinations() throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    let manager = FileManager.default
    let legacy = fixture.root.appending(path: "lx-music-desktop", directoryHint: .isDirectory)
    let data = legacy.appending(path: "LxDatas", directoryHint: .isDirectory)
    let partitions = legacy.appending(path: "Partitions", directoryHint: .isDirectory)
    try manager.createDirectory(at: data, withIntermediateDirectories: true)
    try manager.createDirectory(at: partitions, withIntermediateDirectories: false)
    let link = fixture.root.appending(path: "中转")
    try manager.createSymbolicLink(at: link, withDestinationURL: data)
    let guardPolicy = LegacyPathGuard(additionalProtectedPrefixes: [legacy])
    let service = SQLiteSnapshotService(pathGuard: guardPolicy)
    let before = try digest(fixture.source)
    for target in [
        legacy, legacy.appending(path: "备份"), data.appending(path: "备份"),
        partitions.appending(path: "win-main/新文件"),
        link.appending(path: "未创建/快照.db"),
        link.appending(path: "快照.db"),
        link.appending(path: "../Partitions/快照.db"),
    ] {
        #expect(throws: LibraryError.protectedPath) { try service.snapshot(from: fixture.source, to: target) }
    }
    #expect(try fixture.names(in: data).isEmpty)
    #expect(try fixture.names(in: partitions).isEmpty)
    #expect(try digest(fixture.source) == before)
    let sibling = fixture.root.appending(path: "lx-music-desktop-备份")
    try service.snapshot(from: fixture.source, to: sibling)
    #expect(try fixture.reader.version(at: sibling) == 7)
}

@Test("显式只读放行额外样本不解除目标保护")
func protectedSource() throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    let prefixes = [fixture.inputDirectory]
    let policy = LegacyPathGuard(additionalProtectedPrefixes: prefixes)
    #expect(try fixture.failure(service: SQLiteSnapshotService(pathGuard: policy)) == .protectedPath)
    #expect(throws: LibraryError.protectedPath) { try LibrarySnapshotReader(pathGuard: policy).version(at: fixture.source) }
    let allowed = LegacyPathGuard(additionalProtectedPrefixes: prefixes, allowProtectedSourceRead: true)
    let service = SQLiteSnapshotService(pathGuard: allowed)
    let before = try fixture.digests(in: fixture.inputDirectory)
    try service.snapshot(from: fixture.source, to: fixture.destination)
    #expect(throws: LibraryError.protectedPath) {
        try service.snapshot(from: fixture.destination, to: fixture.inputDirectory.appending(path: "写入.db"))
    }
    #expect(try fixture.digests(in: fixture.inputDirectory) == before)
}

@Test("源库、别名、硬链接、日志及目录均不能作为备份目标")
func destinationAliases() throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    let service = SQLiteSnapshotService()
    let link = fixture.root.appending(path: "软链接")
    let hardLink = fixture.root.appending(path: "硬链接")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: fixture.source)
    try FileManager.default.linkItem(at: fixture.source, to: hardLink)
    let before = try fixture.digests(in: fixture.inputDirectory)
    for target in [
        fixture.source, link, hardLink, URL(fileURLWithPath: fixture.source.path + "-wal"),
        URL(fileURLWithPath: fixture.source.path + "-shm"), URL(fileURLWithPath: fixture.source.path + "-journal"),
    ] {
        #expect(throws: LibraryError.sourceIsDestination) { try service.snapshot(from: fixture.source, to: target) }
    }
    #expect(throws: LibraryError.invalidDestination) {
        try service.snapshot(from: fixture.source, to: fixture.inputDirectory)
    }
    #expect(try fixture.digests(in: fixture.inputDirectory) == before)
}

@Test("拒绝把新主库与已有目标侧车混用")
func staleDestinationLog() throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    let log = URL(fileURLWithPath: fixture.destination.path + "-wal")
    try Data("独立日志".utf8).write(to: log)
    let before = try digest(log)
    #expect(try fixture.failure() == .invalidDestination)
    #expect(try digest(log) == before)
}

@Test("预检空间不足与写入后空间耗尽均保留原件", arguments: strategies)
func lowSpace(strategy: SnapshotStrategy) throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    let low = SQLiteSnapshotService(minimumFreeBytes: 1_000_000, freeSpaceProvider: { _ in 999_999 })
    #expect(try fixture.failure(service: low, strategy: strategy) == .insufficientSpace)
    let fillsDuringWrite = SQLiteSnapshotService { directory in
        let contents = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey])
        for url in contents where url.lastPathComponent.hasPrefix(".snapshot-") {
            if let bytes = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, bytes > 0 { return 0 }
        }
        return Int64.max
    }
    #expect(try fixture.failure(service: fillsDuringWrite, strategy: strategy) == .insufficientSpace)
}

@Test("按页备份中途取消，清理暂存及日志")
func interruptedBackup() throws {
    let fixture = try LibraryFixture()
    try fixture.seed("INSERT INTO music_url VALUES ('曲',hex(zeroblob(256 * 1024)));")
    var checks = 0
    let error = try fixture.failure(strategy: .onlineBackup(pagesPerStep: 1)) {
        checks += 1
        return checks == 6
    }
    #expect(checks == 6)
    #expect(error == .cancelled)
    #expect(try fixture.failure(strategy: .onlineBackup(pagesPerStep: 0)) == .invalidConfiguration)
}

@Test("压缩完成后取消，发布前仍可撤销")
func cancelVacuum() throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    var checks = 0
    let error = try fixture.failure(strategy: .vacuumInto) {
        checks += 1
        return checks == 4
    }
    #expect(error == .cancelled)
}

@Test("硬链接主库及侧车均拒绝只读读取与生成快照")
func hardLinkSourceRejected() throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    let manager = FileManager.default
    let hardSource = fixture.root.appending(path: "硬链接源.db")
    try manager.linkItem(at: fixture.source, to: hardSource)
    let reader = LibrarySnapshotReader()
    let service = SQLiteSnapshotService()
    #expect(throws: LibraryError.protectedPath) { try reader.version(at: hardSource) }
    #expect(throws: LibraryError.protectedPath) { try reader.read(from: hardSource) }
    #expect(throws: LibraryError.protectedPath) { try service.snapshot(from: hardSource, to: fixture.destination) }
    #expect(throws: LibraryError.protectedPath) { try LibraryDatabaseStore(at: hardSource) }
    try manager.removeItem(at: hardSource)

    // 硬链接 -wal 侧车同样必须拒绝。
    let decoy = fixture.root.appending(path: "decoy.db")
    try Data("wal".utf8).write(to: decoy)
    let hardWal = URL(fileURLWithPath: fixture.source.path + "-wal")
    try manager.linkItem(at: decoy, to: hardWal)
    defer { try? manager.removeItem(at: hardWal) }
    #expect(throws: LibraryError.protectedPath) { try reader.version(at: fixture.source) }
    #expect(throws: LibraryError.protectedPath) { try service.snapshot(from: fixture.source, to: fixture.destination) }
    #expect(throws: LibraryError.protectedPath) { try LibraryDatabaseStore(at: fixture.source) }
}

@Test("两种快照策略从 D02 WAL 库生成产物后，均可只读校验、再备份并由 D02 打开写入与冷重开", arguments: strategies)
func snapshotRoundTripWithStore(strategy: SnapshotStrategy) async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.createPlaylist(id: "s1", name: "快照测试")
    try await store.addTracks(to: "s1", tracks: libraryTracks(["t1", "t2"]))
    try await store.close()

    let service = SQLiteSnapshotService()
    let version = try service.snapshot(from: fixture.source, to: fixture.destination, strategy: strategy, requireV7: true)
    #expect(version == 7)
    let read = try LibrarySnapshotReader().read(from: fixture.destination)
    #expect(read.musicInfo.count == 2)

    // 快照产物可再次备份。
    let second = fixture.root.appending(path: "rebackup.db")
    try service.snapshot(from: fixture.destination, to: second, strategy: strategy, requireV7: true)
    #expect(try LibrarySnapshotReader().read(from: second).musicInfo.count == 2)

    // 快照产物可直接交给 D02 打开、写入并冷重开。
    let opened = try LibraryDatabaseStore(at: fixture.destination)
    #expect(try await opened.totalCount(listId: "s1") == 2)
    try await opened.addTracks(to: "s1", tracks: libraryTracks(["t3"]))
    try await opened.close()
    let reopened = try LibraryDatabaseStore(at: fixture.destination)
    #expect(try await reopened.totalCount(listId: "s1") == 3)
    try await reopened.close()
}
