"""Verify a public Updates deployment using read-only transport supplied by the caller."""

import hashlib
import json
import re
from collections.abc import Callable, Iterable, Mapping
from contextlib import AbstractContextManager
from dataclasses import dataclass
from urllib.parse import urlsplit
from xml.etree import ElementTree

CHANNELS = frozenset(("stable", "daylight", "starlight"))
TARGETS = frozenset(
    (
        "WINNT/x86_64",
        "Linux/x86_64",
        "Linux/aarch64",
        "Darwin/x86_64",
        "Darwin/aarch64",
    )
)
MAX_XML_BYTES = 1024 * 1024
MAX_SAFE_INTEGER = 2**53 - 1


class VerificationError(ValueError):
    """An incomplete or inconsistent publication observation."""


@dataclass(frozen=True)
class ApprovedMar:
    channel: str
    size: int
    sha256: str


@dataclass(frozen=True)
class PublicationPlan:
    channel: str
    generation: int
    updates_commit: str
    deployment_id: str
    deployment_target: str
    public_origin: str
    targets: tuple[str, ...]
    endpoint_sha256: Mapping[str, str]
    approved_mars: Mapping[str, ApprovedMar]
    hold: bool = False


@dataclass(frozen=True)
class DeploymentObservation:
    public_origin: str
    updates_commit: str
    deployment_id: str
    deployment_target: str
    status: str


@dataclass(frozen=True)
class PublicResponse:
    status: int
    chunks: Iterable[bytes]


@dataclass(frozen=True)
class MarReference:
    url: str
    size: int
    sha512: str


PublicReader = Callable[[str], AbstractContextManager[PublicResponse]]


def _sha256(value: bytes) -> str:
    return "sha256:" + hashlib.sha256(value).hexdigest()


def _canonical_digest(value: dict) -> str:
    payload = json.dumps(
        value, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    )
    return _sha256(payload.encode("utf-8"))


def _validate_https(url: str):
    try:
        parts = urlsplit(url)
        if (
            parts.scheme == "https"
            and parts.hostname
            and parts.username is None
            and parts.password is None
            and not parts.fragment
        ):
            return parts
    except ValueError as error:
        raise VerificationError("invalid HTTPS URL") from error
    raise VerificationError("expected a credential-free HTTPS URL")


def _validate_plan(plan: PublicationPlan) -> dict[str, str]:
    if plan.channel not in CHANNELS:
        raise VerificationError("unknown publication channel")
    if type(plan.generation) is not int or not 0 < plan.generation <= MAX_SAFE_INTEGER:
        raise VerificationError("generation must be a positive safe integer")
    if (
        not re.fullmatch(r"[0-9a-f]{40}", plan.updates_commit)
        or plan.updates_commit == "0" * 40
    ):
        raise VerificationError("expected a full Updates commit SHA")
    if not plan.deployment_id or plan.deployment_id.strip() != plan.deployment_id:
        raise VerificationError("invalid deployment ID")
    if (
        not plan.deployment_target
        or plan.deployment_target.strip() != plan.deployment_target
    ):
        raise VerificationError("invalid deployment target")
    origin = _validate_https(plan.public_origin)
    if plan.public_origin != f"https://{origin.netloc}":
        raise VerificationError("public origin must contain only the HTTPS origin")
    targets = set(plan.targets)
    if (
        not targets
        or len(targets) != len(plan.targets)
        or not targets <= TARGETS
        or (plan.channel == "stable" and targets != TARGETS)
    ):
        raise VerificationError("invalid channel target inventory")
    paths = {f"browser/{plan.channel}/{target}/update.xml" for target in targets}
    expected_hashes = dict(plan.endpoint_sha256)
    if paths != expected_hashes.keys():
        raise VerificationError(
            "expected XML inventory does not match the channel's targets"
        )
    if any(
        not re.fullmatch(r"sha256:[0-9a-f]{64}", digest)
        for digest in expected_hashes.values()
    ):
        raise VerificationError("expected XML digest is not a SHA-256 digest")
    if plan.hold and plan.approved_mars:
        raise VerificationError(
            "hold verification requires an empty approved MAR inventory"
        )
    return expected_hashes


def _check_deployment(
    plan: PublicationPlan, observation: DeploymentObservation
) -> None:
    if observation.public_origin != plan.public_origin:
        raise VerificationError("active deployment has a different public origin")
    if observation.deployment_target != plan.deployment_target:
        raise VerificationError("active deployment has a different deployment target")
    if observation.updates_commit != plan.updates_commit:
        raise VerificationError("active deployment has a different Updates commit")
    if observation.deployment_id != plan.deployment_id:
        raise VerificationError("active deployment has a different deployment ID")
    if observation.status != "complete":
        raise VerificationError("active deployment is not complete")


def _check_status(response: PublicResponse, url: str) -> None:
    if response.status != 200:
        raise VerificationError(f"{url} returned HTTP {response.status}")


def _read_xml(open_public: PublicReader, url: str, expected_digest: str) -> bytes:
    with open_public(url) as response:
        _check_status(response, url)
        content = bytearray()
        for chunk in response.chunks:
            if len(content) + len(chunk) > MAX_XML_BYTES:
                raise VerificationError(
                    f"XML response exceeds {MAX_XML_BYTES} bytes at {url}"
                )
            content.extend(chunk)
        data = bytes(content)
    if _sha256(data) != expected_digest:
        raise VerificationError(f"XML digest differs at {url}")
    return data


def _mar_references(data: bytes, path: str, hold: bool) -> list[MarReference]:
    try:
        text = data.decode("utf-8")
        if "<!DOCTYPE" in text:
            raise VerificationError(f"XML document types are forbidden at {path}")
        root = ElementTree.fromstring(text)
    except (UnicodeDecodeError, ElementTree.ParseError) as error:
        raise VerificationError(f"invalid updater XML at {path}") from error
    if root.tag != "updates" or root.attrib or (root.text or "").strip():
        raise VerificationError(f"invalid XML updates root at {path}")
    if hold:
        if len(root):
            raise VerificationError(f"hold XML contains an update offer at {path}")
        return []
    if not len(root):
        raise VerificationError(f"release XML contains no update at {path}")

    references = []
    for update in root:
        if (
            update.tag != "update"
            or not len(update)
            or (update.text or "").strip()
            or (update.tail or "").strip()
        ):
            raise VerificationError(f"invalid XML update at {path}")
        for patch in update:
            url = patch.get("URL", "")
            size = patch.get("size", "")
            sha512 = patch.get("hashValue", "")
            if (
                patch.tag != "patch"
                or len(patch)
                or (patch.text or "").strip()
                or (patch.tail or "").strip()
                or patch.get("type") not in ("complete", "partial")
                or patch.get("hashFunction") != "sha512"
                or not re.fullmatch(r"[0-9a-f]{128}", sha512)
                or not re.fullmatch(r"[1-9][0-9]{0,15}", size)
                or int(size) > MAX_SAFE_INTEGER
            ):
                raise VerificationError(f"invalid XML patch at {path}")
            _validate_https(url)
            references.append(MarReference(url, int(size), sha512))
    return references


def _verify_mar(
    open_public: PublicReader,
    reference: MarReference,
    expected: ApprovedMar,
) -> dict:
    sha256 = hashlib.sha256()
    sha512 = hashlib.sha512()
    size = 0
    with open_public(reference.url) as response:
        _check_status(response, reference.url)
        for chunk in response.chunks:
            size += len(chunk)
            if size > expected.size:
                raise VerificationError(
                    f"MAR size exceeds approved size at {reference.url}"
                )
            sha256.update(chunk)
            sha512.update(chunk)
    if size != expected.size:
        raise VerificationError(f"MAR size differs at {reference.url}")
    actual_sha256 = "sha256:" + sha256.hexdigest()
    if actual_sha256 != expected.sha256:
        raise VerificationError(f"MAR SHA-256 differs at {reference.url}")
    actual_sha512 = sha512.hexdigest()
    if actual_sha512 != reference.sha512:
        raise VerificationError(f"XML MAR SHA-512 differs at {reference.url}")
    return {"size": size, "sha256": actual_sha256, "sha512": actual_sha512}


def verify_channel_publication(
    plan: PublicationPlan,
    observe_active_deployment: Callable[[], DeploymentObservation],
    open_public: PublicReader,
) -> dict:
    """Return evidence only after the attributed public bytes are all verified.

    The trusted caller supplies the exact committed XML hashes, the approved
    release asset descriptors, and a current provider observation for the
    public origin. The public reader streams HTTP response body bytes.
    """
    endpoint_sha256 = _validate_plan(plan)
    approved_mars = dict(plan.approved_mars)
    _check_deployment(plan, observe_active_deployment())

    expected_references = {}
    endpoint_mars = {}
    for path in sorted(endpoint_sha256):
        raw = _read_xml(
            open_public, f"{plan.public_origin}/{path}", endpoint_sha256[path]
        )
        references = _mar_references(raw, path, plan.hold)
        endpoint_mars[path] = sorted({reference.url for reference in references})
        for reference in references:
            previous = expected_references.setdefault(reference.url, reference)
            if previous != reference:
                raise VerificationError(
                    f"conflicting XML declarations for {reference.url}"
                )

    if expected_references.keys() != approved_mars.keys():
        raise VerificationError("XML references differ from the approved MAR inventory")
    for url, expected in approved_mars.items():
        if expected.channel != plan.channel:
            raise VerificationError(f"approved MAR has the wrong channel at {url}")
        if (
            type(expected.size) is not int
            or expected.size != expected_references[url].size
        ):
            raise VerificationError(
                f"XML MAR size differs from the approved size at {url}"
            )
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", expected.sha256):
            raise VerificationError(f"invalid approved MAR SHA-256 at {url}")

    mars = {
        url: _verify_mar(open_public, reference, approved_mars[url])
        for url, reference in sorted(expected_references.items())
    }
    _check_deployment(plan, observe_active_deployment())
    report = {
        "schemaVersion": 1,
        "channel": plan.channel,
        "generation": plan.generation,
        "publicOrigin": plan.public_origin,
        "updatesCommit": plan.updates_commit,
        "deploymentId": plan.deployment_id,
        "deploymentTarget": plan.deployment_target,
        "hold": plan.hold,
        "endpointSetDigest": _canonical_digest(endpoint_sha256),
        "endpointSha256": endpoint_sha256,
        "endpointMars": endpoint_mars,
        "mars": mars,
    }
    proof_digest = _canonical_digest(report)
    state_evidence = (
        None
        if plan.hold
        else {
            "stage": "publicly-verified",
            "result": "complete",
            "updatesCommit": plan.updates_commit,
            "deploymentId": plan.deployment_id,
            "endpointSetDigest": report["endpointSetDigest"],
            "proofDigest": proof_digest,
        }
    )
    return {
        "report": report,
        "proofDigest": proof_digest,
        "stateEvidence": state_evidence,
    }
