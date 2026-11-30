"""Reference implementation of Voone's tier and milestone algorithm.
Reproduces the Excel model "Algoritmo_2.xlsx" (Preset A).
Run it to print the four test cases from the spec."""
import math

# ---------- Global parameters (fixed by Voone, not editable by the clinic) ----------
GLOBAL = {
    "program_years": 5,
    "xp_per_euro": 10,
    "xp_rounding": 10,
    "frequencies": {  # visits per year
        "weekly": 48, "every_3_weeks": 17.3, "monthly": 12.1,
        "every_6_8_weeks": 7.4, "every_2_3_months": 5.1, "every_4_6_months": 2.4,
    },
    "tiers": ["bronze", "silver", "gold", "platinum", "diamond"],
    # share of total T a member travels in each tier before moving up
    "share": {"bronze": 0.10, "silver": 0.23, "gold": 0.32, "platinum": 0.35, "diamond": 0.0},
    "milestones_min_max": {"bronze": (2, 3), "silver": (2, 5), "gold": (2, 6), "platinum": (2, 4)},
    "spacing_min_max": {"bronze": (1, 2), "silver": (1.75, 4), "gold": (2.5, 6.5),
                        "platinum": (3.5, 11.5), "diamond": (4.5, 16.5)},
    "bronze_first_milestone_T": 1.25,
    "tier_up_T": 1,
    "booster_extra_T": 1,
}


def round_excel(x):
    """Excel ROUND: .5 always rounds up (no banker's rounding)."""
    return math.floor(x + 0.5 + 1e-9)


def spacing(tier, t_total):
    lo, hi = GLOBAL["spacing_min_max"][tier]
    if tier == "bronze":
        return hi if t_total > 120 else lo
    if t_total > 120:
        return hi
    if t_total > 70:
        return lo + (hi - lo) / 2
    if t_total > 40:
        return lo + (hi - lo) / 4
    return lo


def build_program(clinic):
    g = GLOBAL
    t_total = math.ceil(g["frequencies"][clinic["frequency"]] * g["program_years"] - 1e-9)
    xp_per_T = {t: clinic["average_ticket"] * g["xp_per_euro"] * clinic["multipliers"][t]
                for t in g["tiers"]}

    # 1) Structure: ordered list of milestones with their base T
    rows = []  # (tier, name, base_T)
    for tier in ["bronze", "silver", "gold", "platinum"]:
        t_target = t_total * g["share"][tier]
        sp = spacing(tier, t_total)
        mn, mx = g["milestones_min_max"][tier]
        if tier == "bronze":  # special rule
            n = min(mx, max(mn, round_excel(t_target - g["bronze_first_milestone_T"]),
                            round_excel(t_target - sp)))
        else:
            n = min(mx, max(mn, round_excel((t_target - g["tier_up_T"]) / sp)))
        for i in range(1, n + 1):
            t = g["bronze_first_milestone_T"] if (tier == "bronze" and i == 1) else sp
            rows.append((tier, f"{tier} milestone {i}", t))
        nxt = g["tiers"][g["tiers"].index(tier) + 1]
        rows.append((tier, f"{tier} to {nxt}", g["tier_up_T"]))

    # 2) Rewards (clinic catalog, by position) + booster rule + cumulative XP
    program, xp_total, booster_prev = [], 0.0, False
    for tier, name, t_base in rows:
        reward = clinic["rewards"].get(name, "")
        t = t_base + (g["booster_extra_T"] if booster_prev else 0)
        xp_total += t * xp_per_T[tier]  # accumulate unrounded
        program.append({"tier": tier, "milestone": name, "T": t, "reward": reward,
                        "xp_threshold": round_excel(xp_total / g["xp_rounding"]) * g["xp_rounding"]})
        booster_prev = reward == "booster_x2"

    # 3) Diamond: single segment that repeats forever
    t_d = spacing("diamond", t_total) + (g["booster_extra_T"] if booster_prev else 0)
    diamond = {"T": t_d, "base_xp": xp_total, "xp_per_cycle": t_d * xp_per_T["diamond"],
               "reward": clinic["rewards"].get("diamond milestone 1", "")}
    return t_total, program, diamond


def diamond_threshold(diamond, k):
    """XP threshold of Diamond cycle k (k = 1, 2, 3...)."""
    r = GLOBAL["xp_rounding"]
    return round_excel((diamond["base_xp"] + k * diamond["xp_per_cycle"]) / r) * r


PRESET_A_REWARDS = {
    "bronze milestone 1": "retail_product", "bronze milestone 2": "diagnosis_cross_sell",
    "bronze milestone 3": "booster_x2", "bronze to silver": "silver_tier_benefits",
    "silver milestone 1": "low_cost_treatment", "silver milestone 2": "booster_x2",
    "silver milestone 3": "surprise_reward", "silver milestone 4": "low_cost_treatment",
    "silver milestone 5": "low_cost_treatment", "silver to gold": "gold_tier_benefits",
    "gold milestone 1": "retail_product", "gold milestone 2": "low_cost_treatment",
    "gold milestone 3": "surprise_reward", "gold milestone 4": "low_cost_treatment",
    "gold milestone 5": "low_cost_treatment", "gold milestone 6": "retail_product",
    "gold to platinum": "platinum_tier_benefits",
    "platinum milestone 1": "tbd", "platinum milestone 2": "tbd",
    "platinum milestone 3": "tbd", "platinum milestone 4": "tbd",
    "platinum to diamond": "diamond_tier_benefits", "diamond milestone 1": "tbd",
}
DEFAULT_MULTIPLIERS = {"bronze": 1, "silver": 1, "gold": 1.1, "platinum": 1.2, "diamond": 1.3}

if __name__ == "__main__":
    cases = {
        "A_excel": {"frequency": "every_6_8_weeks", "average_ticket": 80,
                    "multipliers": DEFAULT_MULTIPLIERS, "rewards": PRESET_A_REWARDS},
        "B_monthly": {"frequency": "monthly", "average_ticket": 65,
                      "multipliers": DEFAULT_MULTIPLIERS, "rewards": PRESET_A_REWARDS},
        "C_every_3_weeks": {"frequency": "every_3_weeks", "average_ticket": 120,
                            "multipliers": {"bronze": 1, "silver": 1.05, "gold": 1.15,
                                            "platinum": 1.25, "diamond": 1.4},
                            "rewards": PRESET_A_REWARDS},
        "D_booster_moved": {"frequency": "every_6_8_weeks", "average_ticket": 80,
                            "multipliers": DEFAULT_MULTIPLIERS,
                            "rewards": {**PRESET_A_REWARDS, "bronze milestone 3": "low_cost_treatment",
                                        "gold milestone 2": "booster_x2"}},
    }
    for key, clinic in cases.items():
        t_total, program, diamond = build_program(clinic)
        print(f"\n### {key}  T_total={t_total}")
        for m in program:
            print(f"{m['milestone']:<22} T={m['T']:<7g} XP={m['xp_threshold']:<7} {m['reward']}")
        print(f"diamond (repeats)      T={diamond['T']:g} XP/cycle={diamond['xp_per_cycle']:g} "
              f"cycle1={diamond_threshold(diamond, 1)} cycle2={diamond_threshold(diamond, 2)}")
