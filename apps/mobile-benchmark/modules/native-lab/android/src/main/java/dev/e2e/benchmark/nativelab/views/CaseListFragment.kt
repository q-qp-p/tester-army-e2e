package dev.e2e.benchmark.nativelab.views

import android.os.Bundle
import android.view.View
import androidx.fragment.app.Fragment
import dev.e2e.benchmark.nativelab.R
import dev.e2e.benchmark.nativelab.databinding.NativeLabFragmentCasesBinding

internal class CaseListFragment : Fragment(R.layout.native_lab_fragment_cases) {
  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    val binding = NativeLabFragmentCasesBinding.bind(view)
    val lab = requireActivity() as ViewsLabActivity
    binding.caseForm.setOnClickListener { lab.openCase("Form", FormFragment()) }
    binding.caseDialogs.setOnClickListener { lab.openCase("Dialogs", DialogsFragment()) }
    binding.caseList.setOnClickListener { lab.openCase("List", ListFragment()) }
    binding.casePager.setOnClickListener { lab.openCase("Pager", PagerFragment()) }
    binding.caseMotion.setOnClickListener { lab.openCase("Motion", MotionFragment()) }
  }
}
