import hashlib
import unittest
from contextlib import contextmanager
from dataclasses import replace
from xml.sax.saxutils import quoteattr

from verify_channel_publication import (
    ApprovedMar,
    DeploymentObservation,
    PublicationPlan,
    PublicResponse,
    VerificationError,
    verify_channel_publication,
)

ORIGIN = "https://updates.example.test"
COMMIT = "a" * 40
NEXT_COMMIT = "b" * 40
DEPLOYMENT = "deployment-107"
DEPLOYMENT_TARGET = "pages-project-1"
TARGETS = (
    "WINNT/x86_64",
    "Linux/x86_64",
    "Linux/aarch64",
    "Darwin/x86_64",
    "Darwin/aarch64",
)
ASSETS = ("windows", "linux", "linux-arm", "mac", "mac")
ASSET_ROOT = "https://release.example.test/floorp/stable/"
EMPTY = b'<?xml version="1.0" encoding="UTF-8"?>\n<updates />\n'


def sha256(content):
    return "sha256:" + hashlib.sha256(content).hexdigest()


def feed(*assets):
    patches = []
    for url, content in assets:
        patches.append(
            f'    <patch type="complete" URL={quoteattr(url)} hashFunction="sha512" '
            f'hashValue="{hashlib.sha512(content).hexdigest()}" size="{len(content)}"/>'
        )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n<updates>\n'
        '  <update type="minor">\n' + "\n".join(patches) + "\n  </update>\n</updates>\n"
    ).encode()


def fixture(hold=False):
    xml = {}
    mars = {}
    opened = []
    public = {}
    for target, asset in zip(TARGETS, ASSETS, strict=True):
        path = f"browser/stable/{target}/update.xml"
        asset_url = f"{ASSET_ROOT}{asset}.mar"
        content = f"{asset} signed MAR bytes".encode()
        xml[path] = sha256(EMPTY if hold else feed((asset_url, content)))
        public[f"{ORIGIN}/{path}"] = (
            200,
            EMPTY if hold else feed((asset_url, content)),
        )
        if not hold:
            mars[asset_url] = ApprovedMar("stable", len(content), sha256(content))
            public[asset_url] = (200, content)

    @contextmanager
    def open_public(url):
        opened.append(url)
        status, body = public[url]
        yield PublicResponse(status, (body[:3], body[3:]))

    plan = PublicationPlan(
        channel="stable",
        generation=7,
        updates_commit=COMMIT,
        deployment_id=DEPLOYMENT,
        deployment_target=DEPLOYMENT_TARGET,
        public_origin=ORIGIN,
        targets=TARGETS,
        endpoint_sha256=xml,
        approved_mars=mars,
        hold=hold,
    )
    observation = DeploymentObservation(
        public_origin=ORIGIN,
        updates_commit=COMMIT,
        deployment_id=DEPLOYMENT,
        deployment_target=DEPLOYMENT_TARGET,
        status="complete",
    )
    return plan, observation, public, opened, open_public


class VerifyChannelPublicationTest(unittest.TestCase):
    def test_complete_stable_snapshot_yields_bound_proof_and_reads_each_asset_once(
        self,
    ):
        plan, observation, public, opened, open_public = fixture()
        result = verify_channel_publication(plan, lambda: observation, open_public)
        self.assertEqual(set(opened), set(public))
        self.assertEqual(len(opened), 9)
        self.assertEqual(result["report"]["channel"], "stable")
        self.assertEqual(result["report"]["generation"], 7)
        self.assertEqual(result["report"]["deploymentTarget"], DEPLOYMENT_TARGET)
        self.assertEqual(result["report"]["endpointSha256"], plan.endpoint_sha256)
        self.assertEqual(set(result["report"]["mars"]), set(plan.approved_mars))
        self.assertEqual(
            result["stateEvidence"],
            {
                "stage": "publicly-verified",
                "result": "complete",
                "updatesCommit": COMMIT,
                "deploymentId": DEPLOYMENT,
                "endpointSetDigest": result["report"]["endpointSetDigest"],
                "proofDigest": result["proofDigest"],
            },
        )
        self.assertEqual(
            verify_channel_publication(plan, lambda: observation, open_public), result
        )

    def test_wrong_commit_deployment_or_origin_fails_before_fetch_even_with_identical_bytes(
        self,
    ):
        plan, observation, _, opened, open_public = fixture()
        for wrong, expected in (
            (replace(observation, updates_commit=NEXT_COMMIT), "commit"),
            (replace(observation, deployment_id="stale-deployment"), "deployment ID"),
            (
                replace(observation, deployment_target="different-project"),
                "deployment target",
            ),
            (
                replace(observation, public_origin="https://other.example.test"),
                "origin",
            ),
        ):
            with (
                self.subTest(wrong=wrong),
                self.assertRaisesRegex(VerificationError, expected),
            ):
                verify_channel_publication(plan, lambda wrong=wrong: wrong, open_public)
        self.assertEqual(opened, [])

    def test_failure_or_partial_deploy_can_retry_only_when_exact_deploy_is_complete(
        self,
    ):
        plan, observation, _, opened, open_public = fixture()
        for status in ("partial", "failed", "pending"):
            with (
                self.subTest(status=status),
                self.assertRaisesRegex(VerificationError, "complete"),
            ):
                verify_channel_publication(
                    plan,
                    lambda status=status: replace(observation, status=status),
                    open_public,
                )
        self.assertEqual(opened, [])
        self.assertEqual(
            verify_channel_publication(plan, lambda: observation, open_public)[
                "stateEvidence"
            ]["deploymentId"],
            DEPLOYMENT,
        )

    def test_rejects_if_notification_or_other_channel_push_changes_active_deploy_mid_check(
        self,
    ):
        plan, observation, _, opened, open_public = fixture()
        for deployment in ("notification-108", "daylight-109"):
            observations = iter(
                (
                    observation,
                    replace(
                        observation,
                        updates_commit=NEXT_COMMIT,
                        deployment_id=deployment,
                    ),
                )
            )
            with (
                self.subTest(deployment=deployment),
                self.assertRaisesRegex(VerificationError, "commit"),
            ):
                verify_channel_publication(plan, observations.__next__, open_public)
        self.assertEqual(len(opened), 18)

    def test_rejects_partial_expected_inventory_and_cross_channel_xml(self):
        plan, observation, _, opened, open_public = fixture()
        hashes = dict(plan.endpoint_sha256)
        path, digest = hashes.popitem()
        for alternate in (
            replace(plan, endpoint_sha256=hashes),
            replace(plan, targets=TARGETS[:-1], endpoint_sha256=hashes),
            replace(
                plan,
                endpoint_sha256={**hashes, path.replace("stable", "daylight"): digest},
            ),
        ):
            with (
                self.subTest(alternate=alternate),
                self.assertRaisesRegex(VerificationError, "inventory"),
            ):
                verify_channel_publication(alternate, lambda: observation, open_public)
        self.assertEqual(opened, [])

    def test_daylight_uses_its_approved_subset_and_does_not_read_stable(self):
        plan, observation, public, opened, open_public = fixture()
        target = "Linux/x86_64"
        stable_path = f"browser/stable/{target}/update.xml"
        daylight_path = f"browser/daylight/{target}/update.xml"
        asset_url = "https://release.example.test/floorp/daylight/linux.mar"
        _, asset = public[f"{ASSET_ROOT}linux.mar"]
        xml = feed((asset_url, asset))
        public[f"{ORIGIN}/{daylight_path}"] = (200, xml)
        public[asset_url] = (200, asset)
        daylight = replace(
            plan,
            channel="daylight",
            targets=(target,),
            endpoint_sha256={daylight_path: sha256(xml)},
            approved_mars={
                asset_url: ApprovedMar("daylight", len(asset), sha256(asset))
            },
        )
        result = verify_channel_publication(daylight, lambda: observation, open_public)
        self.assertEqual(result["report"]["channel"], "daylight")
        self.assertEqual(result["report"]["endpointMars"], {daylight_path: [asset_url]})
        self.assertEqual(opened, [f"{ORIGIN}/{daylight_path}", asset_url])
        self.assertNotIn(f"{ORIGIN}/{stable_path}", opened)

    def test_rejects_one_missing_or_wrong_public_xml_even_if_every_other_body_matches(
        self,
    ):
        plan, observation, public, opened, open_public = fixture()
        path = f"{ORIGIN}/browser/stable/Darwin/aarch64/update.xml"
        original = public[path][1]
        for response, expected in (
            ((404, b""), "HTTP 404"),
            ((200, original + b"\n"), "XML digest"),
        ):
            public[path] = response
            with (
                self.subTest(response=response),
                self.assertRaisesRegex(VerificationError, expected),
            ):
                verify_channel_publication(plan, lambda: observation, open_public)
        self.assertFalse(set(plan.approved_mars).intersection(opened))

    def test_rejects_a_cross_channel_mar_even_if_xml_and_mar_bytes_match(self):
        plan, observation, _, opened, open_public = fixture()
        mar_url, mar = next(iter(plan.approved_mars.items()))
        plan = replace(
            plan,
            approved_mars={
                **plan.approved_mars,
                mar_url: replace(mar, channel="daylight"),
            },
        )
        with self.assertRaisesRegex(VerificationError, "channel"):
            verify_channel_publication(plan, lambda: observation, open_public)
        self.assertFalse(set(plan.approved_mars).intersection(opened))

    def test_rejects_same_length_mar_with_wrong_sha256_and_short_or_partial_mar(self):
        plan, observation, public, _, open_public = fixture()
        url = f"{ASSET_ROOT}mac.mar"
        original = public[url][1]
        for response, error in (
            ((200, b"X" + original[1:]), "MAR SHA-256"),
            ((200, original[:-1]), "MAR size"),
            ((200, original + b"X"), "MAR size"),
            ((206, original), "HTTP 206"),
        ):
            public[url] = response
            with (
                self.subTest(response=response),
                self.assertRaisesRegex(VerificationError, error),
            ):
                verify_channel_publication(plan, lambda: observation, open_public)

    def test_checks_sha512_from_xml_even_if_approved_sha256_matches(self):
        plan, observation, public, _, open_public = fixture()
        url = f"{ASSET_ROOT}linux.mar"
        changed = b"X" + public[url][1][1:]
        public[url] = (200, changed)
        updated = {
            **plan.approved_mars,
            url: ApprovedMar("stable", len(changed), sha256(changed)),
        }
        with self.assertRaisesRegex(VerificationError, "XML MAR SHA-512"):
            verify_channel_publication(
                replace(plan, approved_mars=updated), lambda: observation, open_public
            )

    def test_collects_every_patch_and_rejects_an_unapproved_reference_before_asset_reads(
        self,
    ):
        plan, observation, public, opened, open_public = fixture()
        url = f"{ASSET_ROOT}windows.mar"
        second_url = f"{ASSET_ROOT}windows-partial.mar"
        content = b"backup patch bytes"
        endpoint = "browser/stable/WINNT/x86_64/update.xml"
        xml = feed((url, public[url][1]), (second_url, content))
        public[f"{ORIGIN}/{endpoint}"] = (200, xml)
        public[second_url] = (200, content)
        plan = replace(
            plan, endpoint_sha256={**plan.endpoint_sha256, endpoint: sha256(xml)}
        )
        with self.assertRaisesRegex(VerificationError, "approved MAR inventory"):
            verify_channel_publication(plan, lambda: observation, open_public)
        self.assertNotIn(second_url, opened)
        approved_mars = {
            **plan.approved_mars,
            second_url: ApprovedMar("stable", len(content), sha256(content)),
        }
        result = verify_channel_publication(
            replace(plan, approved_mars=approved_mars), lambda: observation, open_public
        )
        self.assertEqual(
            result["report"]["mars"][second_url]["sha256"], sha256(content)
        )

    def test_hold_proof_requires_no_offers_at_all_endpoints_and_cannot_advance_release(
        self,
    ):
        plan, observation, public, opened, open_public = fixture(hold=True)
        result = verify_channel_publication(plan, lambda: observation, open_public)
        self.assertEqual(result["report"]["hold"], True)
        self.assertEqual(result["report"]["mars"], {})
        self.assertIsNone(result["stateEvidence"])
        self.assertEqual(len(opened), 5)
        path = "browser/stable/Linux/aarch64/update.xml"
        resurrected = feed(
            (ASSET_ROOT + "linux-arm.mar", b"stale authorized-looking bytes")
        )
        public[f"{ORIGIN}/{path}"] = (200, resurrected)
        with self.assertRaisesRegex(VerificationError, "hold"):
            verify_channel_publication(
                replace(
                    plan,
                    endpoint_sha256={**plan.endpoint_sha256, path: sha256(resurrected)},
                ),
                lambda: observation,
                open_public,
            )

    def test_malformed_xml_with_the_expected_byte_digest_cannot_pass(self):
        plan, observation, public, _, open_public = fixture()
        path = "browser/stable/WINNT/x86_64/update.xml"
        for invalid in (
            b"<updates><update><patch></update></updates>",
            b"<html/>",
            b"<!DOCTYPE updates><updates/>",
            b"<updates><update><not-a-mar/></update></updates>",
        ):
            public[f"{ORIGIN}/{path}"] = (200, invalid)
            with (
                self.subTest(invalid=invalid),
                self.assertRaisesRegex(VerificationError, "XML"),
            ):
                verify_channel_publication(
                    replace(
                        plan,
                        endpoint_sha256={**plan.endpoint_sha256, path: sha256(invalid)},
                    ),
                    lambda: observation,
                    open_public,
                )


if __name__ == "__main__":
    unittest.main()
