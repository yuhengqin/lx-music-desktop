struct OrderRow: Equatable, Sendable {
    let id: String
    let order: Int64
}

typealias OrderUpdate = OrderRow

enum SparseOrderPlanner {
    static let step: Int64 = 1024
    static let orderLimit: Int64 = 1 << 50

    static func initialOrder(index: Int) -> Int64 {
        (Int64(index) + 1) * step
    }

    static func allocateOrders(count: Int, prev: Int64? = nil, next: Int64? = nil) -> [Int64]? {
        let range = -orderLimit...orderLimit
        guard count >= 0, range.contains(prev ?? 0), range.contains(next ?? 0) else { return nil }
        if let left = prev, let right = next {
            let span = right - left
            guard span > count else { return nil }
            let divisor = Int64(count) + 1
            var orders = [Int64]()
            var last = left
            for i in 0..<count {
                // 乘积可能超过 64 位，商始终小于 span。两端都已限界。
                let product = span.multipliedFullWidth(by: Int64(i) + 1)
                let order = left + divisor.dividingFullWidth(product).quotient
                guard order > last, order < right, range.contains(order) else { return nil }
                orders.append(order)
                last = order
            }
            return orders
        }
        guard count > 0 else { return [] }
        guard count <= 2 * orderLimit / step else { return nil }
        let first = next.map { $0 - Int64(count) * step } ?? ((prev ?? 0) + step)
        guard first >= -orderLimit, first + Int64(count - 1) * step <= orderLimit else { return nil }
        return (0..<count).map { first + Int64($0) * step }
    }

    static func insertionIndex(position: Int, length: Int) -> Int {
        position < 0 ? max(0, length + position) : min(length, position)
    }

    /// position 为移除选区后的插入下标。窗口外各取一行作为边界，不改这两行。
    static func planOrderMove(
        moved: [OrderRow], position: Int, remaining: Int,
        readWindow: (_ offset: Int, _ count: Int) throws -> [OrderRow]
    ) rethrows -> [OrderUpdate]? {
        guard position >= 0, position <= remaining else { return nil }
        if moved.isEmpty { return [] }
        for width in [0, 64, 256, 1024] {
            if width >= remaining { break }
            let start = max(0, min(position - width / 2, remaining - width))
            let end = start + width
            let offset = max(0, start - 1)
            let count = end - offset + (end < remaining ? 1 : 0)
            var rows = try readWindow(offset, count)
            guard rows.count == count else { return nil }
            let prev = start > 0 ? rows.removeFirst().order : nil
            let next = end < remaining ? rows.removeLast().order : nil
            if let orders = allocateOrders(count: width + moved.count, prev: prev, next: next) {
                rows.insert(contentsOf: moved, at: position - start)
                return zip(rows, orders).compactMap { row, order in
                    row.order == order ? nil : OrderUpdate(id: row.id, order: order)
                }
            }
            if prev == nil || next == nil { break }
        }
        return nil
    }
}
