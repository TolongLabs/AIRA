"""Setup turns automatic updates on for a new installation only."""

from unittest.mock import patch

import test_install_failures as failures
from deploy.cli import auto, compose, install, main


class SetupTests(failures.TempEnv):
    state = failures.StagedRetryTests.state
    mappings = failures.StagedRetryTests.mappings
    starter = failures.StagedRetryTests.starter
    project = failures.StagedRetryTests.project
    base_patches = failures.StagedRetryTests.base_patches
    start_all = failures.StagedRetryTests.start_all

    def setups(self, *options):
        home = self.root / "aira"
        flag = self.state()
        self.start_all(self.base_patches(home, flag))
        with patch.object(compose, "compose_up", side_effect=self.starter(home, flag)), \
                patch.object(auto, "after_setup", return_value="SENTENCE") as enrol:
            results = [install.run_setup(failures.fresh_args(home, **more))[0] for more in options]
        self.assertEqual([r["outcome"] for r in results], ["ok"] * len(options), results)
        return enrol, results

    def test_a_new_installation_is_enrolled_once(self):
        enrol, results = self.setups({"auto_update": True}, {"auto_update": True})
        self.assertEqual(enrol.call_count, 1)
        self.assertIn("SENTENCE", results[0]["warnings"])
        self.assertNotIn("SENTENCE", results[1]["warnings"])

    def test_the_flag_leaves_it_off(self):
        enrol, _ = self.setups({"auto_update": False})
        enrol.assert_not_called()

    def test_setup_and_start_offer_the_flag_and_default_to_on(self):
        for command in ("setup", "start"):
            parser = main.build_parser()
            self.assertTrue(parser.parse_args([command]).auto_update)
            self.assertFalse(parser.parse_args([command, "--no-auto-update"]).auto_update)
