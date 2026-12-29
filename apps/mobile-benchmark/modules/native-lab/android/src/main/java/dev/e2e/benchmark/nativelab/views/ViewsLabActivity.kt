package dev.e2e.benchmark.nativelab.views

import android.os.Bundle
import android.view.Menu
import android.view.MenuInflater
import android.view.MenuItem
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.MenuProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import androidx.fragment.app.Fragment
import androidx.fragment.app.commit
import androidx.lifecycle.ViewModel
import dev.e2e.benchmark.nativelab.NativeScreenResult
import dev.e2e.benchmark.nativelab.R
import dev.e2e.benchmark.nativelab.databinding.NativeLabActivityViewsBinding

internal class ViewsLabViewModel : ViewModel() {
  var savedValues: Map<String, String> = emptyMap()
}

class ViewsLabActivity : AppCompatActivity() {
  private val viewModel: ViewsLabViewModel by viewModels()

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val binding = NativeLabActivityViewsBinding.inflate(layoutInflater)
    setContentView(binding.root)
    ViewCompat.setOnApplyWindowInsetsListener(binding.root) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
      )
      view.updatePadding(left = bars.left, top = bars.top, right = bars.right, bottom = bars.bottom)
      WindowInsetsCompat.CONSUMED
    }

    setSupportActionBar(binding.toolbar)
    supportActionBar?.setDisplayHomeAsUpEnabled(true)
    addMenuProvider(
      object : MenuProvider {
        override fun onCreateMenu(menu: Menu, menuInflater: MenuInflater) {
          menuInflater.inflate(R.menu.native_lab_menu_views, menu)
        }

        override fun onMenuItemSelected(menuItem: MenuItem): Boolean {
          if (menuItem.itemId != R.id.native_done) return false
          NativeScreenResult.finish(this@ViewsLabActivity, "done", viewModel.savedValues)
          return true
        }
      },
    )

    supportFragmentManager.addOnBackStackChangedListener(::updateToolbar)
    if (savedInstanceState == null) {
      supportFragmentManager.commit { replace(R.id.case_container, CaseListFragment()) }
    }
    updateToolbar()
  }

  override fun onSupportNavigateUp(): Boolean {
    if (!supportFragmentManager.popBackStackImmediate()) {
      NativeScreenResult.finish(this, "cancel", emptyMap())
    }
    return true
  }

  fun openCase(title: String, fragment: Fragment) {
    supportFragmentManager.commit {
      setReorderingAllowed(true)
      replace(R.id.case_container, fragment)
      addToBackStack(title)
    }
  }

  private fun updateToolbar() {
    val entries = supportFragmentManager.backStackEntryCount
    supportActionBar?.apply {
      if (entries == 0) {
        setTitle(R.string.native_lab_views_title)
        setHomeAsUpIndicator(R.drawable.native_lab_ic_close)
        setHomeActionContentDescription(R.string.native_lab_cancel)
      } else {
        title = supportFragmentManager.getBackStackEntryAt(entries - 1).name
        setHomeAsUpIndicator(R.drawable.native_lab_ic_arrow_back)
        setHomeActionContentDescription(androidx.appcompat.R.string.abc_action_bar_up_description)
      }
    }
  }
}
