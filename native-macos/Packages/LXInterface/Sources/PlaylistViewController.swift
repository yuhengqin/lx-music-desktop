import AppKit
import LXDomain
import LXLibrary

@MainActor
final class PlaylistViewController: NSViewController, NSTableViewDataSource, NSTableViewDelegate, NSSearchFieldDelegate {
    let model: PlaylistViewModel
    let table = NSTableView()
    let search = NSSearchField()
    let picker = NSPopUpButton()
    private let status = NSTextField(labelWithString: "")
    private let scroll = NSScrollView()
    private let directory: URL
    private var updating = false
    private(set) var searchUpdate: Task<Void, Never>?
    private(set) var rowCount = ReuseCount()
    private(set) var cellCount = ReuseCount()
    private(set) var displayError: (any Error)?

    init(directory: URL, store: LibraryDatabaseStore? = nil) {
        model = PlaylistViewModel(store: store)
        self.directory = directory
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    override func loadView() {
        view = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 500))
        picker.addItems(withTitles: FixtureList.allCases.filter { $0 != .favorites }.map(\.title))
        picker.setAccessibilityLabel("选择样本歌单")
        picker.target = self
        picker.action = #selector(changeList)
        search.placeholderString = "搜索歌曲、歌手或专辑"
        search.setAccessibilityLabel("搜索当前歌单")
        search.delegate = self
        status.textColor = .secondaryLabelColor
        status.lineBreakMode = .byTruncatingTail
        status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let bar = NSStackView(views: [picker, status, search])
        bar.spacing = 14
        bar.alignment = .centerY
        bar.orientation = .horizontal
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.autohidesScrollers = true
        scroll.documentView = table
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(
            self, selector: #selector(updateStatus), name: NSView.boundsDidChangeNotification, object: scroll.contentView
        )
        for subview in [bar, scroll] {
            subview.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(subview)
        }
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: view.topAnchor, constant: 12),
            bar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            bar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),
            search.widthAnchor.constraint(equalToConstant: 210),
            scroll.topAnchor.constraint(equalTo: bar.bottomAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        table.style = .fullWidth
        table.rowHeight = 28
        table.usesAlternatingRowBackgroundColors = true
        table.allowsColumnReordering = false
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.setAccessibilityLabel("歌单曲目")
        for (title, width, minimum) in [("序号", 66, 54), ("歌曲名", 390, 160), ("歌手", 220, 100), ("时长", 80, 64)] {
            let column = NSTableColumn(identifier: .init(title))
            column.title = title
            column.minWidth = CGFloat(minimum)
            column.width = CGFloat(width)
            column.resizingMask = title == "歌曲名" || title == "歌手" ? [.autoresizingMask, .userResizingMask] : []
            table.addTableColumn(column)
        }
        table.delegate = self
        table.dataSource = self
        model.onChange = { [weak self] in self?.refresh() }
        model.onPage = { [weak self] range in self?.populateRows(in: range) }
    }

    @objc private func changeList() {
        search.stringValue = ""
        request()
    }

    func controlTextDidChange(_ obj: Notification) {
        if (search.currentEditor() as? NSTextView)?.hasMarkedText() == true { return }
        searchUpdate = request()
    }

    @discardableResult
    func request() -> Task<Void, Never> {
        let list = FixtureList.allCases[picker.indexOfSelectedItem]
        return model.request(list, from: directory, keyword: search.stringValue)
    }

    private func refresh() {
        if model.isLoading || model.failure != nil {
            updateStatus()
            return
        }
        displayError = nil
        updating = true
        let count = model.result?.totalCount ?? 0
        if table.numberOfRows != count {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0
                if table.numberOfRows == 0 {
                    // 空表没有在用的行，让 AppKit 在布局时按需创建首屏。
                    table.reloadData()
                } else {
                    // 连续换词只调整行数，保留并重填已有视图。
                    table.noteNumberOfRowsChanged()
                }
            }
        }
        if count > 0 { table.scrollRowToVisible(0) }
        populateRows(in: 0..<count)
        if let row = model.selectedRow {
            table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        } else {
            table.deselectAll(nil)
        }
        updating = false
        updateStatus()
    }

    private func populateRows(in range: Range<Int>) {
        table.enumerateAvailableRowViews { [self] rowView, row in
            guard range.contains(row) else { return }
            let item = displayedRow(at: row)
            for (index, column) in table.tableColumns.enumerated() {
                guard let field = rowView.view(atColumn: index) as? NSTextField else { continue }
                populate(field, column: column, row: row, item: item)
            }
        }
    }

    @objc private func updateStatus() {
        var message = model.result?.adapterKind == SQLitePlaylistAdapter.kind ? "SQLite 样本曲库" : "只读样本原型"
        if model.isLoading {
            message += " · 正在载入"
        } else if let error = model.failure ?? displayError {
            message += " · 载入失败，\(error)"
        } else if let adapter = model.result {
            message += " · \(adapter.originalCount) 首"
            if !adapter.keyword.isEmpty { message += " · 匹配 \(adapter.totalCount) 首" }
            if adapter.skippedCount > 0 { message += " · 跳过 \(adapter.skippedCount) 首信息损坏的歌曲" }
            let first = table.rows(in: table.visibleRect).location
            if first < adapter.totalCount {
                let size = adapter.pageSize
                message += " · 第 \(first / size + 1)/\((adapter.totalCount + size - 1) / size) 页"
            }
        }
        if model.cancelled > 0 { message += " · 已取消 \(model.cancelled) 次" }
        if status.stringValue != message {
            status.stringValue = message
            status.toolTip = message
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int {
        model.result?.totalCount ?? 0
    }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        let id = NSUserInterfaceItemIdentifier("曲目行")
        let cached = tableView.makeView(withIdentifier: id, owner: self) as? NSTableRowView
        rowCount.record(reusing: cached != nil)
        if let cached { return cached }
        let view = NSTableRowView()
        view.identifier = id
        return view
    }

    private func displayedRow(at row: Int) -> PlaylistPage.Row? {
        do { return try model.row(at: row) }
        catch {
            displayError = error
            updateStatus()
            return nil
        }
    }

    func tableView(_ tableView: NSTableView, viewFor column: NSTableColumn?, row: Int) -> NSView? {
        guard let column else { return nil }
        let item = displayedRow(at: row)
        let field: NSTextField
        let cached = tableView.makeView(withIdentifier: column.identifier, owner: self) as? NSTextField
        cellCount.record(reusing: cached != nil)
        if let cached {
            field = cached
        } else {
            field = NSTextField(labelWithString: "")
            field.identifier = column.identifier
            field.lineBreakMode = .byTruncatingTail
            field.maximumNumberOfLines = 1
            field.font = .systemFont(ofSize: NSFont.systemFontSize)
            if column.title == "序号" || column.title == "时长" {
                field.alignment = .right
                field.font = .monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .regular)
            }
        }
        populate(field, column: column, row: row, item: item)
        return field
    }

    private func populate(_ field: NSTextField, column: NSTableColumn, row: Int, item: PlaylistPage.Row?) {
        guard let item else {
            field.stringValue = ""
            field.setAccessibilityLabel(nil)
            field.toolTip = nil
            return
        }
        switch column.title {
        case "序号": field.stringValue = String(row + 1)
        case "歌曲名": field.stringValue = item.name
        case "歌手": field.stringValue = item.singer
        default: field.stringValue = item.interval ?? "—"
        }
        field.setAccessibilityLabel("\(column.title)，\(field.stringValue)")
        field.toolTip = field.stringValue
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        if !updating { model.select(table.selectedRow) }
    }
}
