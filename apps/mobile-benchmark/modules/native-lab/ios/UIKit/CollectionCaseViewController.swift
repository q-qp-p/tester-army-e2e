import UIKit

private struct ShelfItem: Hashable {
  let shelf: Int
  let item: Int
}

private final class ShelfCell: UICollectionViewCell {
  let titleLabel = UILabel()
  let tapsLabel = UILabel()

  override init(frame: CGRect) {
    super.init(frame: frame)
    contentView.backgroundColor = .secondarySystemBackground
    contentView.layer.cornerRadius = 12
    titleLabel.font = .preferredFont(forTextStyle: .headline)
    tapsLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
    tapsLabel.textColor = .secondaryLabel
    let stack = UIStackView(arrangedSubviews: [titleLabel, tapsLabel])
    stack.axis = .vertical
    stack.spacing = 4
    stack.translatesAutoresizingMaskIntoConstraints = false
    contentView.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 12),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -12),
      stack.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }
}

final class CollectionCaseViewController: LabCaseViewController, UICollectionViewDelegate {
  private static let shelves = 6
  private static let itemsPerShelf = 12

  private var taps: [ShelfItem: Int] = [:]
  private var totalTaps = 0
  private lazy var collectionView = UICollectionView(frame: .zero, collectionViewLayout: makeLayout())
  private var dataSource: UICollectionViewDiffableDataSource<Int, ShelfItem>?

  init(session: LabSession) {
    super.init(title: "Collection", session: session, status: ["last-cell", "last-cell-taps", "total-taps"])
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    collectionView.delegate = self
    collectionView.accessibilityIdentifier = "shelves"
    embed(collectionView)

    let cell = UICollectionView.CellRegistration<ShelfCell, ShelfItem> { [weak self] cell, _, item in
      cell.titleLabel.text = "Item \(item.item)"
      cell.tapsLabel.text = "taps: \(self?.taps[item] ?? 0)"
      cell.tapsLabel.accessibilityIdentifier = "taps-\(item.shelf)-\(item.item)"
      cell.accessibilityIdentifier = "cell-\(item.shelf)-\(item.item)"
    }
    let header = UICollectionView.SupplementaryRegistration<UICollectionViewListCell>(
      elementKind: UICollectionView.elementKindSectionHeader
    ) { view, _, indexPath in
      var content = UIListContentConfiguration.groupedHeader()
      content.text = "Shelf \(indexPath.section + 1)"
      view.contentConfiguration = content
    }
    let dataSource = UICollectionViewDiffableDataSource<Int, ShelfItem>(
      collectionView: collectionView
    ) { collectionView, indexPath, item in
      collectionView.dequeueConfiguredReusableCell(using: cell, for: indexPath, item: item)
    }
    dataSource.supplementaryViewProvider = { collectionView, _, indexPath in
      collectionView.dequeueConfiguredReusableSupplementary(using: header, for: indexPath)
    }
    self.dataSource = dataSource

    var snapshot = NSDiffableDataSourceSnapshot<Int, ShelfItem>()
    for shelf in 1...Self.shelves {
      snapshot.appendSections([shelf])
      snapshot.appendItems((1...Self.itemsPerShelf).map { ShelfItem(shelf: shelf, item: $0) }, toSection: shelf)
    }
    dataSource.apply(snapshot, animatingDifferences: false)

    status.set("last-cell", "none")
    status.set("last-cell-taps", "0")
    status.set("total-taps", "0")
  }

  private func makeLayout() -> UICollectionViewLayout {
    let item = NSCollectionLayoutItem(
      layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .fractionalHeight(1))
    )
    let group = NSCollectionLayoutGroup.horizontal(
      layoutSize: NSCollectionLayoutSize(widthDimension: .absolute(132), heightDimension: .absolute(88)),
      subitems: [item]
    )
    let section = NSCollectionLayoutSection(group: group)
    section.orthogonalScrollingBehavior = .continuous
    section.interGroupSpacing = 12
    section.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: 16, bottom: 20, trailing: 16)
    section.boundarySupplementaryItems = [
      NSCollectionLayoutBoundarySupplementaryItem(
        layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .estimated(36)),
        elementKind: UICollectionView.elementKindSectionHeader,
        alignment: .top
      ),
    ]
    return UICollectionViewCompositionalLayout(section: section)
  }

  func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
    collectionView.deselectItem(at: indexPath, animated: false)
    guard let dataSource, let item = dataSource.itemIdentifier(for: indexPath) else { return }
    taps[item, default: 0] += 1
    totalTaps += 1
    status.set("last-cell", "\(item.shelf)-\(item.item)")
    status.set("last-cell-taps", String(taps[item, default: 0]))
    status.set("total-taps", String(totalTaps))
    var snapshot = dataSource.snapshot()
    snapshot.reconfigureItems([item])
    dataSource.apply(snapshot, animatingDifferences: false)
  }
}
