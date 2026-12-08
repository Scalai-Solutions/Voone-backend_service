import { boostText, referralText } from "../../engine/boost-text";
import { historyText } from "../../engine/history-text";
import { LoyaltyCard } from "../../engine/loyalty-card";
import { availableRewardCount, availableRewardsText } from "../../engine/rewards-text";
import { tierBenefitsText } from "../../engine/tier-benefits-text";
import { PASS_LABELS } from "./apple-pass.strings";
import { PassField } from "./passkit";

export interface StoreCardFields {
  headerFields: PassField[];
  primaryFields: PassField[];
  secondaryFields: PassField[];
  auxiliaryFields: PassField[];
  backFields: PassField[];
}

/**
 * A tappable link on the back. No label of its own: the clinic's own wording is the link, and a
 * second line above it saying the same thing in capitals read as two buttons.
 */
const linkField = (key: string, text: string, url: string): PassField => ({
  key,
  value: url,
  attributedValue: `<a href='${encodeURI(url)}'>${text}</a>`
});

/**
 * Maps loyalty data onto a storeCard's five field slots.
 *
 * Every `key` must be unique across all five arrays: a PassType keeps one shared key pool
 * and throws when a duplicate is pushed.
 *
 * Fields with no backing column are omitted rather than filled with placeholders, so a
 * member with no credit or reward yet gets a card that is simply shorter, not wrong.
 *
 * `changeMessage` is inert until a Wallet Web Service exists, but costs nothing now and
 * makes the eventual push-update change a one-liner.
 *
 * Note on ClinicTemplate: `pointsLabel` and `tierLabel` are read here as field *labels*,
 * matching their names. The frontend's starter data puts value-like text in `tierLabel`
 * ("Miembro Gold"), so this reading needs confirming against the clinic-template code.
 */
export const buildStoreCardFields = (data: LoyaltyCard): StoreCardFields => {
  const headerFields: PassField[] = [];
  const secondaryFields: PassField[] = [
    { key: "member", label: PASS_LABELS.member, value: data.member.fullName }
  ];
  const auxiliaryFields: PassField[] = [];
  const backFields: PassField[] = [];

  if (data.tier) {
    headerFields.push({
      key: "tier",
      label: data.template.tierLabel,
      value: data.tier,
      textAlignment: "PKTextAlignmentRight",
      changeMessage: PASS_LABELS.tierChangeMessage
    });
  }

  // The stamp-card count: how many rewards are waiting, shown even at zero. Beside the level in the
  // header, where it is seen without opening the card. Only for a clinic on a programme.
  if (data.rewards) {
    headerFields.push({
      key: "rewards",
      label: PASS_LABELS.rewards,
      value: `🎁 ${availableRewardCount(data)}`,
      textAlignment: "PKTextAlignmentRight",
      changeMessage: PASS_LABELS.rewardsChangeMessage
    });
  }

  // What the programme has saved the member, on the front beside the name and number. Absent until
  // the first saving, so a new member's card has no cell that reads zero. No changeMessage: a total
  // that only ever grows is not worth a lock-screen alert on its own.
  if (data.savings) {
    secondaryFields.push({
      key: "savings",
      label: PASS_LABELS.savings,
      value: data.savings.cents / 100,
      currencyCode: data.savings.currency,
      textAlignment: "PKTextAlignmentRight"
    });
  }

  if (data.credit) {
    secondaryFields.push({
      key: "credit",
      label: PASS_LABELS.credit,
      // Apple renders currency from a unit amount, not cents.
      value: data.credit.cents / 100,
      currencyCode: data.credit.currency,
      textAlignment: "PKTextAlignmentRight"
    });
  }

  if (data.reward) {
    // iOS shrinks a long value to fit its cell, so a sentence here is unreadable. Where the reward's
    // name and the distance are known apart, the cell carries only the distance; the name is in the
    // "available rewards" text on the back. Otherwise the whole description stays, as before.
    const short = data.reward.title !== undefined && data.reward.remainingPoints !== undefined;

    auxiliaryFields.push(
      {
        key: "reward",
        label: short ? PASS_LABELS.remaining : PASS_LABELS.reward,
        value: short
          ? `${(data.reward.remainingPoints as number).toLocaleString("es-ES")} puntos`
          : data.reward.description
      },
      {
        key: "progress",
        label: PASS_LABELS.progress,
        // Apple's percent formatter multiplies by 100, so it wants a fraction.
        value: data.reward.progressPercent / 100,
        numberStyle: "PKNumberStylePercent",
        textAlignment: "PKTextAlignmentRight"
      }
    );
  }

  // On the front as well as the back: it is what reception asks for, and a member should not
  // have to flip the card to find it. Only a real code is shown; the long serial never is.
  // Beside the name, not in the reward row: the reward text is the longest thing on the card and
  // a fourth cell on one row shrinks it to unreadable.
  if (data.member.code) {
    secondaryFields.splice(1, 0, {
      key: "memberNo",
      label: PASS_LABELS.memberNo,
      value: data.member.code
    });
  }

  // The back of the pass, in the order the Voone team asked for ("Order and copy", point 1):
  // information, the tier's benefits with the rewards catalogue, the rewards, the buttons, the
  // referral, the history, the messages, call, write, and "member since" last.
  //
  // No "Programa" row (the card's own name is on its front), no "Próxima recompensa" row (the
  // rewards text already names the next reward and how far it is) and no member number on the back
  // (it is under the QR on the front, once).

  // 1. Information.
  if (data.template.infoText) {
    backFields.push({ key: "info", label: PASS_LABELS.info, value: data.template.infoText });
  }

  // 2. The tier's benefits, and the link to the rewards catalogue (the clinic's club page).
  const tierText = tierBenefitsText(data);

  if (tierText !== undefined) {
    // The programme's benefits for the member's tier, in the place and under the key of the
    // hand-typed text it replaces.
    backFields.push({ key: "benefits", label: PASS_LABELS.tierBenefits, value: tierText });
  } else if (data.template.benefitsText) {
    backFields.push({
      key: "benefits",
      label: PASS_LABELS.benefits,
      value: data.template.benefitsText
    });
  }

  if (data.template.catalogueUrl) {
    backFields.push(linkField("catalogue", PASS_LABELS.catalogue, data.template.catalogueUrl));
  }

  // 3. The rewards waiting, and right after them a pending x2: it is the next thing the member can
  // act on. No changeMessage on the x2: appearing and disappearing must not buzz the phone.
  const rewardsText = availableRewardsText(data);

  if (rewardsText !== undefined) {
    backFields.push({
      key: "availableRewards",
      label: PASS_LABELS.availableRewards,
      value: rewardsText
    });
  }

  const boost = boostText(data);

  if (boost !== undefined) {
    backFields.push({ key: "boost", label: PASS_LABELS.boost, value: boost });
  }

  // 4. The buttons: the main one (book), the clinic's own, then its website. Tappable links, the
  // same ones the Google card carries. Apple renders <a href> in the attributed value of a back
  // field as a link.
  if (data.template.appointmentUrl) {
    backFields.push(
      linkField("book", data.template.appLinkText ?? "Reservar cita", data.template.appointmentUrl)
    );
  }

  (data.template.extraButtons ?? []).forEach((button, index) => {
    backFields.push(linkField(`button${index + 1}`, button.label, button.url));
  });

  if (data.template.websiteUrl) {
    backFields.push(linkField("website", "Visitar la web", data.template.websiteUrl));
  }

  // 5. Recommending the clinic: the member's code and the sign-up link that carries it, the link
  // tappable (the url is built already percent-encoded, so it is not encoded again). No
  // changeMessage: it is always there and never news.
  const referral = referralText(data);

  if (referral !== undefined && data.referral) {
    backFields.push({
      key: "referral",
      label: PASS_LABELS.referral,
      value: referral,
      attributedValue: `Tu código: ${data.referral.code}. Comparte este enlace: <a href='${data.referral.url}'>${data.referral.url}</a>`
    });
  }

  // 6. The latest movements, one line each. Back only, and no changeMessage: the points field
  // already notifies on a visit, and a second buzz for the same visit would only be noise.
  const history = historyText(data);

  if (history !== undefined) {
    backFields.push({ key: "history", label: PASS_LABELS.history, value: history });
  }

  // 7. The clinic's latest message. Apple has no free-form push, so the message rides in a field
  // whose changeMessage shows the new value on the lock screen; the push that follows is the
  // ordinary pass update. The text carries its own send date, which is what makes the same
  // words sent on a later day a new value.
  if (data.message) {
    backFields.push({
      key: "lastMessage",
      label: PASS_LABELS.lastMessage,
      value: data.message.text,
      changeMessage: PASS_LABELS.messageChangeMessage
    });
  }

  // 8 and 9. Call the centre, write to the centre.
  if (data.template.contact?.call) {
    backFields.push(
      linkField("call", data.template.contact.call.label, data.template.contact.call.url)
    );
  }

  if (data.template.contact?.message) {
    backFields.push(
      linkField("message", data.template.contact.message.label, data.template.contact.message.url)
    );
  }

  // 10. Member since.
  if (data.member.memberSince) {
    backFields.push({
      key: "memberSince",
      label: PASS_LABELS.memberSince,
      value: data.member.memberSince
    });
  }

  // A member with no short code yet (signed up before Member.code existed and not yet backfilled)
  // has no number on the front either, so the serial number stays on the back as the one
  // identifier on the card. It is `voone-member-<uuid>`, 49 characters nobody can read off a
  // phone, but better than none. It cannot simply be shortened: Apple identifies an installed pass
  // by (passTypeIdentifier, serialNumber), so changing it orphans the copy on the member's phone.
  if (!data.member.code) {
    backFields.push({
      key: "serialNumber",
      label: PASS_LABELS.serialNumber,
      value: data.serialNumber
    });
  }

  return {
    headerFields,
    primaryFields: [
      {
        key: "points",
        label: data.template.pointsLabel,
        value: data.points,
        numberStyle: "PKNumberStyleDecimal",
        changeMessage: PASS_LABELS.pointsChangeMessage
      }
    ],
    secondaryFields,
    auxiliaryFields,
    backFields
  };
};
