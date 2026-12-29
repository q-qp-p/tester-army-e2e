package dev.e2e.benchmark.nativelab.views

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.os.Bundle
import android.view.ContextMenu
import android.view.Menu
import android.view.MenuInflater
import android.view.MenuItem
import android.view.View
import android.widget.ArrayAdapter
import android.widget.Toast
import androidx.appcompat.widget.PopupMenu
import androidx.core.view.MenuProvider
import androidx.fragment.app.Fragment
import androidx.lifecycle.Lifecycle
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import dev.e2e.benchmark.nativelab.R
import dev.e2e.benchmark.nativelab.databinding.NativeLabFragmentDialogsBinding
import dev.e2e.benchmark.nativelab.databinding.NativeLabSheetBinding
import java.util.Calendar
import java.util.Locale

private val Colors = arrayOf("Red", "Green", "Blue")
private val Toppings = arrayOf("Cheese", "Mushrooms", "Olives")
private val SheetOptions = (1..30).map { "Option $it" }

internal class DialogsFragment : Fragment(R.layout.native_lab_fragment_dialogs) {
  private var binding: NativeLabFragmentDialogsBinding? = null
  private var alertResult = "none"
  private var color = Colors.first()
  private val toppings = BooleanArray(Toppings.size)
  private var date = "2026-01-15"
  private var time = "09:30"
  private var popupResult = "none"
  private var overflowResult = "none"
  private var contextResult = "none"
  private var toasts = 0
  private var snackbarResult = "none"
  private var sheetResult = "none"
  private var sheetDismissals = 0
  private var behindPresses = 0

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    val binding = NativeLabFragmentDialogsBinding.bind(view).also { binding = it }

    binding.behindButton.setOnClickListener {
      behindPresses += 1
      render()
    }
    binding.openAlert.setOnClickListener { showAlert() }
    binding.openSingleChoice.setOnClickListener { showSingleChoice() }
    binding.openMultiChoice.setOnClickListener { showMultiChoice() }
    binding.openDate.setOnClickListener { showDatePicker() }
    binding.openTime.setOnClickListener { showTimePicker() }
    binding.openPopup.setOnClickListener { showPopup(it) }
    binding.openSheet.setOnClickListener { showSheet() }
    binding.showToast.setOnClickListener {
      Toast.makeText(requireContext(), "Saved to drafts", Toast.LENGTH_LONG).show()
      toasts += 1
      render()
    }
    binding.showSnackbar.setOnClickListener {
      Snackbar.make(binding.dialogsRoot, "Message archived", Snackbar.LENGTH_INDEFINITE)
        .setAction("Undo") {
          snackbarResult = "undo"
          render()
        }
        .show()
    }
    registerForContextMenu(binding.contextTarget)

    requireActivity().addMenuProvider(
      object : MenuProvider {
        override fun onCreateMenu(menu: Menu, menuInflater: MenuInflater) {
          menuInflater.inflate(R.menu.native_lab_menu_dialogs, menu)
        }

        override fun onMenuItemSelected(menuItem: MenuItem): Boolean {
          overflowResult = when (menuItem.itemId) {
            R.id.overflow_refresh -> "refresh"
            R.id.overflow_settings -> "settings"
            else -> return false
          }
          render()
          return true
        }
      },
      viewLifecycleOwner,
      Lifecycle.State.RESUMED,
    )
    render()
  }

  override fun onDestroyView() {
    binding = null
    super.onDestroyView()
  }

  override fun onCreateContextMenu(menu: ContextMenu, view: View, menuInfo: ContextMenu.ContextMenuInfo?) {
    requireActivity().menuInflater.inflate(R.menu.native_lab_menu_context, menu)
  }

  override fun onContextItemSelected(item: MenuItem): Boolean {
    contextResult = when (item.itemId) {
      R.id.context_copy -> "copy"
      R.id.context_remove -> "remove"
      else -> return super.onContextItemSelected(item)
    }
    render()
    return true
  }

  private fun render() {
    val binding = binding ?: return
    binding.alertResult.text = "alert-result: $alertResult"
    binding.color.text = "color: $color"
    binding.toppings.text = "toppings: ${Toppings.filterIndexed { index, _ -> toppings[index] }.joinToString(",").ifEmpty { "none" }}"
    binding.date.text = "date: $date"
    binding.time.text = "time: $time"
    binding.popupResult.text = "popup-result: $popupResult"
    binding.overflowResult.text = "overflow-result: $overflowResult"
    binding.contextResult.text = "context-result: $contextResult"
    binding.toasts.text = "toasts: $toasts"
    binding.snackbarResult.text = "snackbar-result: $snackbarResult"
    binding.sheetResult.text = "sheet-result: $sheetResult"
    binding.sheetDismissals.text = "sheet-dismissals: $sheetDismissals"
    binding.behindPresses.text = "behind-presses: $behindPresses"
  }

  private fun showAlert() {
    fun finish(result: String) {
      alertResult = result
      render()
    }
    MaterialAlertDialogBuilder(requireContext())
      .setTitle("Delete draft?")
      .setMessage("This cannot be undone.")
      .setPositiveButton("Delete") { _, _ -> finish("delete") }
      .setNegativeButton("Cancel") { _, _ -> finish("cancel") }
      .setNeutralButton("Later") { _, _ -> finish("later") }
      .setOnCancelListener { finish("dismissed") }
      .show()
  }

  private fun showSingleChoice() {
    var picked = Colors.indexOf(color)
    MaterialAlertDialogBuilder(requireContext())
      .setTitle("Color")
      .setSingleChoiceItems(Colors, picked) { _, which -> picked = which }
      .setPositiveButton("OK") { _, _ ->
        color = Colors[picked]
        render()
      }
      .setNegativeButton("Cancel", null)
      .show()
  }

  private fun showMultiChoice() {
    val picked = toppings.copyOf()
    MaterialAlertDialogBuilder(requireContext())
      .setTitle("Toppings")
      .setMultiChoiceItems(Toppings, picked) { _, which, checked -> picked[which] = checked }
      .setPositiveButton("OK") { _, _ ->
        picked.copyInto(toppings)
        render()
      }
      .setNegativeButton("Cancel", null)
      .show()
  }

  private fun showDatePicker() {
    DatePickerDialog(
      requireContext(),
      { _, year, month, day ->
        date = String.format(Locale.US, "%04d-%02d-%02d", year, month + 1, day)
        render()
      },
      2026,
      Calendar.JANUARY,
      15,
    ).show()
  }

  private fun showTimePicker() {
    TimePickerDialog(
      requireContext(),
      { _, hour, minute ->
        time = String.format(Locale.US, "%02d:%02d", hour, minute)
        render()
      },
      9,
      30,
      true,
    ).show()
  }

  private fun showPopup(anchor: View) {
    PopupMenu(requireContext(), anchor).apply {
      inflate(R.menu.native_lab_menu_popup)
      setOnMenuItemClickListener { item ->
        popupResult = item.title.toString().lowercase()
        render()
        true
      }
    }.show()
  }

  private fun showSheet() {
    val dialog = BottomSheetDialog(requireContext())
    val sheet = NativeLabSheetBinding.inflate(layoutInflater)
    sheet.sheetOptions.adapter = ArrayAdapter(requireContext(), android.R.layout.simple_list_item_1, SheetOptions)
    sheet.sheetOptions.setOnItemClickListener { _, _, position, _ ->
      sheetResult = SheetOptions[position]
      render()
      dialog.dismiss()
    }
    dialog.setContentView(sheet.root)
    dialog.setOnCancelListener {
      sheetDismissals += 1
      render()
    }
    dialog.show()
  }
}
