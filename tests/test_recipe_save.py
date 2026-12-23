"""Saving custom recipes: one PATCH per editor section, and new recipes that aren't ready yet."""

from unittest.mock import AsyncMock, patch

import pytest
from aiohttp import ClientResponseError
from cookidoo_api import Cookidoo, CookidooRequestException

import cookidoo_service
from cookidoo_service import PATCH_SECTIONS, SectionedCookidoo, patch_parts


def payload(image=None):
    return Cookidoo._build_custom_recipe_payload(
        name="Soup",
        ingredients=["1 onion"],
        steps=["Chop."],
        servings=4,
        active_time=600,
        total_time=1800,
        hints=["Hot"],
        machine_types=["TM6"],
        unit_text="portion",
        image=image,
        image_owned_by_user=image is not None,
        work_status="PRIVATE",
        requires_annotations_check=False,
    )


def refused(status):
    error = CookidooRequestException("Update custom recipe failed due to request exception.")
    error.__cause__ = ClientResponseError(None, (), status=status)  # type: ignore[arg-type]
    return error


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(cookidoo_service, "NEW_RECIPE_DELAYS", (0, 0, 0))
    return SectionedCookidoo.__new__(SectionedCookidoo)


def test_payload_is_split_into_sections_without_losing_fields():
    full = {**payload("prod/img/customer-recipe/abc.jpg"), "newField": 1}
    parts = patch_parts(full)
    assert [tuple(p) for p in parts] == [*PATCH_SECTIONS, ("newField",)]
    assert {k: v for p in parts for k, v in p.items()} == full


def test_no_image_is_not_sent():
    assert not any("image" in p for p in patch_parts(payload()))


async def test_new_recipe_is_retried_until_it_can_be_edited(client):
    with patch.object(Cookidoo, "_patch_custom_recipe", AsyncMock()) as send:
        parts = patch_parts(payload())
        send.side_effect = [refused(400), refused(400), *[None] * len(parts)]
        await client._patch_custom_recipe("01ABC", payload(), "update")
    assert [c.args[1] for c in send.await_args_list] == [parts[0], parts[0], *parts]


@pytest.mark.parametrize(
    "outcomes, calls",
    [
        ([refused(400)] * 4, 4),  # never becomes ready
        ([None, refused(400)], 2),  # the content is refused: not retried
        ([refused(429)], 1),  # rate limited: more requests only make it worse
    ],
)
async def test_other_refusals_are_raised(client, outcomes, calls):
    with patch.object(Cookidoo, "_patch_custom_recipe", AsyncMock(side_effect=outcomes)) as send:
        with pytest.raises(CookidooRequestException):
            await client._patch_custom_recipe("01ABC", payload(), "update")
    assert send.await_count == calls
