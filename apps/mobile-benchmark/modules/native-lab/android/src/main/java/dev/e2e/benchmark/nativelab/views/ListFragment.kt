package dev.e2e.benchmark.nativelab.views

import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import androidx.fragment.app.Fragment
import androidx.recyclerview.widget.ItemTouchHelper
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import dev.e2e.benchmark.nativelab.R
import dev.e2e.benchmark.nativelab.databinding.NativeLabFragmentListBinding
import dev.e2e.benchmark.nativelab.databinding.NativeLabItemChipBinding
import dev.e2e.benchmark.nativelab.databinding.NativeLabItemChipsBinding
import dev.e2e.benchmark.nativelab.databinding.NativeLabItemRowBinding

private const val RowCount = 500
private const val ChipCount = 20
private const val RefreshMillis = 500L
private const val HeaderCount = 1

internal class ListFragment : Fragment(R.layout.native_lab_fragment_list) {
  private val rows = (1..RowCount).toMutableList()
  private val favorites = mutableMapOf<Int, Int>()
  private var refreshes = 0
  private var dismissed = "none"
  private var lastFavorite = "none"
  private var rowPresses = 0
  private var chip = "none"

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    val binding = NativeLabFragmentListBinding.bind(view)

    fun render() {
      binding.refreshes.text = "refreshes: $refreshes"
      binding.rowCount.text = "row-count: ${rows.size}"
      binding.dismissed.text = "dismissed: $dismissed"
      binding.lastFavorite.text = "last-favorite: $lastFavorite"
      binding.favoritePresses.text = "favorite-presses: ${favorites.values.sum()}"
      binding.rowPresses.text = "row-presses: $rowPresses"
      binding.chip.text = "chip: $chip"
      binding.order.text = "order: ${rows.take(4).joinToString(",")}"
    }

    val adapter = RowsAdapter(
      rows = rows,
      onChip = {
        chip = it
        render()
      },
      onRow = {
        rowPresses += 1
        render()
      },
      onFavorite = { row ->
        val presses = (favorites[row] ?: 0) + 1
        favorites[row] = presses
        lastFavorite = "Row $row x$presses"
        render()
      },
    )
    binding.rows.layoutManager = LinearLayoutManager(requireContext())
    binding.rows.adapter = adapter

    ItemTouchHelper(
      object : ItemTouchHelper.SimpleCallback(ItemTouchHelper.UP or ItemTouchHelper.DOWN, ItemTouchHelper.LEFT) {
        override fun getMovementFlags(recyclerView: RecyclerView, viewHolder: RecyclerView.ViewHolder): Int =
          if (viewHolder is RowHolder) super.getMovementFlags(recyclerView, viewHolder) else 0

        override fun canDropOver(
          recyclerView: RecyclerView,
          current: RecyclerView.ViewHolder,
          target: RecyclerView.ViewHolder,
        ): Boolean = target is RowHolder

        override fun onMove(
          recyclerView: RecyclerView,
          viewHolder: RecyclerView.ViewHolder,
          target: RecyclerView.ViewHolder,
        ): Boolean {
          val from = viewHolder.bindingAdapterPosition
          val to = target.bindingAdapterPosition
          rows.add(to - HeaderCount, rows.removeAt(from - HeaderCount))
          adapter.notifyItemMoved(from, to)
          render()
          return true
        }

        override fun onSwiped(viewHolder: RecyclerView.ViewHolder, direction: Int) {
          val position = viewHolder.bindingAdapterPosition
          dismissed = "Row ${rows.removeAt(position - HeaderCount)}"
          adapter.notifyItemRemoved(position)
          render()
        }
      },
    ).attachToRecyclerView(binding.rows)

    binding.refresh.setOnRefreshListener {
      binding.refresh.postDelayed(
        {
          refreshes += 1
          binding.refresh.isRefreshing = false
          render()
        },
        RefreshMillis,
      )
    }
    render()
  }
}

private class RowHolder(val binding: NativeLabItemRowBinding) : RecyclerView.ViewHolder(binding.root)

private class ChipsHolder(binding: NativeLabItemChipsBinding) : RecyclerView.ViewHolder(binding.root)

private class RowsAdapter(
  private val rows: List<Int>,
  private val onChip: (String) -> Unit,
  private val onRow: () -> Unit,
  private val onFavorite: (Int) -> Unit,
) : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
  override fun getItemCount(): Int = rows.size + HeaderCount

  override fun getItemViewType(position: Int): Int =
    if (position < HeaderCount) R.layout.native_lab_item_chips else R.layout.native_lab_item_row

  override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
    val inflater = LayoutInflater.from(parent.context)
    if (viewType == R.layout.native_lab_item_row) {
      return RowHolder(NativeLabItemRowBinding.inflate(inflater, parent, false))
    }
    val chips = NativeLabItemChipsBinding.inflate(inflater, parent, false)
    chips.chips.layoutManager = LinearLayoutManager(parent.context, RecyclerView.HORIZONTAL, false)
    chips.chips.adapter = ChipsAdapter(onChip)
    return ChipsHolder(chips)
  }

  override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
    if (holder !is RowHolder) return
    val row = rows[position - HeaderCount]
    holder.binding.rowTitle.text = "Row $row"
    holder.binding.favoriteButton.contentDescription = "Favorite row $row"
    holder.binding.root.setOnClickListener { onRow() }
    holder.binding.favoriteButton.setOnClickListener { onFavorite(row) }
  }
}

private class ChipHolder(val binding: NativeLabItemChipBinding) : RecyclerView.ViewHolder(binding.root)

private class ChipsAdapter(private val onChip: (String) -> Unit) : RecyclerView.Adapter<ChipHolder>() {
  override fun getItemCount(): Int = ChipCount

  override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ChipHolder =
    ChipHolder(NativeLabItemChipBinding.inflate(LayoutInflater.from(parent.context), parent, false))

  override fun onBindViewHolder(holder: ChipHolder, position: Int) {
    val label = "Chip ${position + 1}"
    holder.binding.chipItem.text = label
    holder.binding.chipItem.setOnClickListener { onChip(label) }
  }
}
