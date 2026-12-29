@testable import LXLibrary
import Testing

private typealias Planner = SparseOrderPlanner

@Test("固定步长、首尾边界和移除选区后的负偏移")
func sparseOrderBounds() {
    let limit = Planner.orderLimit
    #expect(limit == 1_125_899_906_842_624)
    #expect(Planner.initialOrder(index: 0) == 1024)
    #expect(Planner.initialOrder(index: 49_999) == 51_200_000)
    #expect(Planner.allocateOrders(count: 3) == [1024, 2048, 3072])
    #expect(Planner.allocateOrders(count: 2, next: 1024) == [-1024, 0])
    #expect(Planner.allocateOrders(count: 2, prev: limit - 2048) == [limit - 1024, limit])
    #expect(Planner.allocateOrders(count: 2, next: -limit + 1024) == nil)
    #expect(Planner.allocateOrders(count: 2, prev: limit - 1024) == nil)
    #expect(Planner.allocateOrders(count: 2, prev: 1, next: 3) == nil)
    #expect(Planner.allocateOrders(count: 1, prev: 1, next: 0) == nil)
    #expect(Planner.allocateOrders(count: 1, prev: Int64.min, next: Int64.max) == nil)
    #expect(Planner.allocateOrders(count: Int.max, prev: 1) == nil)
    #expect(Planner.allocateOrders(count: -1) == nil)
    #expect(Planner.allocateOrders(count: 0) == [])
    #expect(Planner.insertionIndex(position: -1, length: 7) == 6)
    #expect(Planner.insertionIndex(position: Int.min, length: 7) == 0)
    #expect(Planner.insertionIndex(position: Int.max, length: 7) == 7)
}

@Test("大跨度等分与旧版整数乘除逐点一致，乘积超出 64 位")
func sparseWideSpan() throws {
    let limit = Planner.orderLimit
    let orders = try #require(Planner.allocateOrders(count: 10_001, prev: -limit + 13, next: limit - 37))
    #expect(orders.count == 10_001)
    #expect(orders[0] == -1_125_674_771_888_234)
    #expect(orders[4096] == -203_521_998_757_403)
    #expect(orders[5000] == -12)
    #expect(orders[9191] == 943_540_593_796_695)
    #expect(orders[10_000] == 1_125_674_771_888_209)
    #expect(zip(orders, orders.dropFirst()).allSatisfy { $0 < $1 })
}

@Test("按需扩大排序窗口，只改动窗口内位置变化的行", arguments: [0, 64, 256, 1024, 1400])
func sparseWindows(width: Int) throws {
    let gap = 700 + width / 2
    var reads: [Int] = []
    let updates = Planner.planOrderMove(
        moved: [OrderRow(id: "选中", order: 8000)], position: 700, remaining: 1399
    ) { offset, count in
        reads.append(count - 2)
        return (offset..<(offset + count)).map { i in
            OrderRow(id: String(i), order: Int64(i < gap ? i : i + 5000))
        }
    }
    #expect(reads == [0, 64, 256, 1024].filter { $0 <= width })
    if width == 1400 {
        #expect(updates == nil)
    } else {
        let changes = try #require(updates)
        #expect(changes.count <= width + 1)
        #expect(changes.contains { $0.id == "选中" })
        for row in changes where row.id != "选中" {
            let index = try #require(Int(row.id))
            #expect((700 - width / 2..<gap).contains(index))
            #expect(row.order != Int64(index))
        }
    }
}

@Test("触及保护边界直接归中，未变化的移动不产生更新")
func sparseEdgeMove() {
    let item = OrderRow(id: "甲", order: 1024)
    var reads = 0
    let result = Planner.planOrderMove(moved: [item], position: 0, remaining: 2000) { _, _ in
        reads += 1
        return [OrderRow(id: "乙", order: -Planner.orderLimit)]
    }
    #expect(result == nil)
    #expect(reads == 1)
    let unchanged = Planner.planOrderMove(moved: [item], position: 0, remaining: 1) { _, _ in
        [OrderRow(id: "乙", order: 2048)]
    }
    #expect(unchanged == [])
}
