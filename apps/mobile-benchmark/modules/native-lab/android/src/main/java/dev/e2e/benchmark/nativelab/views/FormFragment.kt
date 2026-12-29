package dev.e2e.benchmark.nativelab.views

import android.os.Bundle
import android.telephony.PhoneNumberFormattingTextWatcher
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.SeekBar
import androidx.core.widget.doAfterTextChanged
import androidx.fragment.app.Fragment
import androidx.fragment.app.activityViewModels
import dev.e2e.benchmark.nativelab.R
import dev.e2e.benchmark.nativelab.databinding.NativeLabFragmentFormBinding

internal class FormFragment : Fragment(R.layout.native_lab_fragment_form) {
  private val viewModel: ViewsLabViewModel by activityViewModels()
  private var saves = 0

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    val binding = NativeLabFragmentFormBinding.bind(view)

    fun render() {
      binding.saves.text = "saves: $saves"
      binding.terms.text = "terms: ${if (binding.termsCheckbox.isChecked) "yes" else "no"}"
      binding.notifications.text = "notifications: ${if (binding.notificationsSwitch.isChecked) "on" else "off"}"
      binding.plan.text = "plan: ${binding.selectedPlan()}"
      binding.volume.text = "volume: ${binding.volumeSeekbar.progress}"
      binding.country.text = "country: ${binding.countrySpinner.selectedItem}"
      binding.language.text = "language: ${binding.languageSpinner.selectedItem}"
      binding.phone.text = "phone: ${binding.phoneField.text}"
    }

    val onSelected = object : AdapterView.OnItemSelectedListener {
      override fun onItemSelected(parent: AdapterView<*>?, selected: View?, position: Int, id: Long) = render()

      override fun onNothingSelected(parent: AdapterView<*>?) = render()
    }

    binding.nameField.doAfterTextChanged { binding.saveButton.isEnabled = !it.isNullOrBlank() }
    binding.phoneField.addTextChangedListener(PhoneNumberFormattingTextWatcher("US"))
    binding.phoneField.doAfterTextChanged { render() }
    binding.termsCheckbox.setOnCheckedChangeListener { _, _ -> render() }
    binding.notificationsSwitch.setOnCheckedChangeListener { _, _ -> render() }
    binding.planGroup.setOnCheckedChangeListener { _, _ -> render() }
    binding.volumeSeekbar.setOnSeekBarChangeListener(
      object : SeekBar.OnSeekBarChangeListener {
        override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) = render()

        override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit

        override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
      },
    )
    binding.countrySpinner.onItemSelectedListener = onSelected
    binding.languageSpinner.onItemSelectedListener = onSelected
    binding.cityField.setAdapter(
      ArrayAdapter(
        requireContext(),
        android.R.layout.simple_dropdown_item_1line,
        resources.getStringArray(R.array.native_lab_cities),
      ),
    )
    binding.saveButton.setOnClickListener {
      saves += 1
      viewModel.savedValues = mapOf(
        "name" to binding.nameField.text.toString(),
        "age" to binding.ageField.text.toString(),
        "password-length" to binding.passwordField.length().toString(),
        "phone" to binding.phoneField.text.toString(),
        "terms" to if (binding.termsCheckbox.isChecked) "yes" else "no",
        "notifications" to if (binding.notificationsSwitch.isChecked) "on" else "off",
        "plan" to binding.selectedPlan(),
        "volume" to binding.volumeSeekbar.progress.toString(),
        "country" to binding.countrySpinner.selectedItem.toString(),
        "language" to binding.languageSpinner.selectedItem.toString(),
        "city" to binding.cityField.text.toString(),
      )
      render()
    }
    render()
  }

  private fun NativeLabFragmentFormBinding.selectedPlan(): String = when (planGroup.checkedRadioButtonId) {
    R.id.plan_pro -> "Pro"
    R.id.plan_team -> "Team"
    else -> "Free"
  }
}
