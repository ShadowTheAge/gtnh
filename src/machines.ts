import { maxHeaderSize } from "http";
import { RecipeModel, OverclockResult } from "./page.js";
import { Fluid, Goods, Item, Recipe, RecipeInOut, RecipeIoType, RecipeType, Repository } from "./repository.js";
import { TIER_LV, TIER_MV, TIER_LUV, TIER_ZPM, TIER_UV, TIER_UHV, TIER_UEV, TIER_UIV, TIER_UXV, CoilTierNames } from "./utils.js";
import { voltageTier, getFusionTierByStartupCost, formatTicksAsTime } from "./utils.js";

export type MachineCoefficient<T> = Exclude<T, Function> | ((recipe:RecipeModel, choices:{[key:string]:number}) => T);

export abstract class Overclocker {
    public abstract calculate(recipeModel:RecipeModel, overclockTiers:number): OverclockResult;
}

export class StandardOverclocker extends Overclocker{
    maxPerfect: number;
    maxNormal: number;
    multiplier: number;

    private constructor(maxPerfect:number, maxNormal:number, multiplier:number) {
        super();
        this.maxPerfect = maxPerfect;
        this.maxNormal = maxNormal;
        this.multiplier = multiplier;
    }

    static onlyPerfect(maxPerfect=MAX_OVERCLOCK, multiplier:number=4) {
        return new StandardOverclocker(maxPerfect, 0, multiplier);
    }

    static onlyNormal(maxNormal=MAX_OVERCLOCK) {
        return new StandardOverclocker(0, maxNormal, 4);
    }

    static perfectThenNormal(maxPerfect=MAX_OVERCLOCK) {
        return new StandardOverclocker(maxPerfect, MAX_OVERCLOCK, 4);
    }

    public calculate(recipeModel:RecipeModel, overclockTiers:number): OverclockResult {
        let overclockSpeed = 1;
        let overclockPower = 1;
        let nameParts : string[] = [];

        if (this.maxPerfect == 0 && this.maxNormal == 0) {
            return {overclockSpeed:1, overclockPower:1, perfectOverclocks:0, overclockName: "Can't overclock"};
        } else {

            let perfectOverclocks = Math.min(this.maxPerfect, overclockTiers);
            let normalOverclocks = Math.min(this.maxNormal, overclockTiers - perfectOverclocks);

            if (perfectOverclocks > 0) {
                overclockSpeed = Math.pow(this.multiplier, perfectOverclocks);
                let showCapped = perfectOverclocks == this.maxPerfect && normalOverclocks == 0;
                let suffix = showCapped ? " (capped)" : "";
                if (this.multiplier == 4) {
                    nameParts.push("Perfect OC x" + perfectOverclocks + suffix)
                } else {
                    nameParts.push(this.multiplier + "/" + this.multiplier + " OC x" + perfectOverclocks + suffix)
                }
            }
            if (normalOverclocks > 0) {
                let showCapped = normalOverclocks == this.maxNormal;
                let suffix = showCapped ? " (capped)" : "";
                let coef = Math.pow(2, normalOverclocks);
                overclockSpeed *= coef;
                overclockPower *= coef;
                nameParts.push("OC x" + normalOverclocks + suffix)
            }

            let overclockName = nameParts.join(", ");
            return { overclockSpeed, overclockPower, perfectOverclocks, overclockName };
        }
    }
}

export class NullOverclocker extends Overclocker {
    private constructor() {
        super()
    }

    public calculate(recipeModel:RecipeModel, overclockTiers:number): OverclockResult {
        return {overclockSpeed:1, overclockPower:1, perfectOverclocks:0, overclockName: "Can't overclock"};
    }

    public static instance = new NullOverclocker();
}

export class OverclockerFromClosure extends Overclocker {
    closure: (recipe:RecipeModel, overclockTiers: number) => OverclockResult;

    constructor(closure:(recipe:RecipeModel, overclockTiers: number) => OverclockResult) {
        super();
        this.closure = closure;
    }

    public calculate(recipeModel: RecipeModel, overclockTiers: number): OverclockResult {
        return this.closure(recipeModel, overclockTiers);
    }
}

const MAX_OVERCLOCK = Number.POSITIVE_INFINITY;

export type Machine = {
    choices?: {[key:string]:Choice};
    enforceChoiceConstraints?: (recipe:RecipeModel, choices:{[key:string]:number}) => void;
    overclocker: MachineCoefficient<Overclocker>;
    speed: MachineCoefficient<number>;
    power: MachineCoefficient<number>;
    parallels: MachineCoefficient<number>;
    recipe?: (recipe:RecipeModel, choices:{[key:string]:number}, items:RecipeInOut[]) => RecipeInOut[];
    info?: MachineCoefficient<string>;
    ignoreParallelLimit?: boolean;
    fixedVoltageTier?: MachineCoefficient<number>;
    excludesRecipe?: (recipe:Recipe) => boolean;
    roundAfterParallels?: boolean;
    extraOverclocks?: MachineCoefficient<number>; // overclocks allowed above the voltage tier (still limited by available EU)
}

export function GetParameter<T>(coefficient: MachineCoefficient<T>, recipeModel:RecipeModel): T {
    if (typeof coefficient === "function")
        return (coefficient as ((recipe:RecipeModel, choices:{[key:string]:number}) => T))(recipeModel, recipeModel.choices);
    else 
        return coefficient;
}

export type Choice = {
    description: string;
    visible?: (choices:{[key:string]:number}) => boolean; // hidden choices keep their value
    choices?: string[];
    min?: number;
    max?: number;
}

function createEditableCopy(items: RecipeInOut[]): RecipeInOut[] {
    return items.map(item => ({ ...item }));
}

let CoilTierChoice:Choice = {
    description: "Coils",
    choices: CoilTierNames.map((name, index) => `T${index+1}: ${name}`),
}

type MachineList = {
    [key: string]: Machine;
}

export const machines: MachineList = {};

export const singleBlockMachine:Machine = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
    excludesRecipe: (recipe:Recipe) => {
        return (recipe.gtRecipe?.MetadataByKey("compression_tier") ?? 0) > 0;
    }
};

const singleBlockMachineWith22Overclock:Machine = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: (recipe, choices) => {
        return Math.pow(0.5, recipe.voltageTier);
    },
    parallels: 1,
};

// GT: "Only produce the first N item output of each recipe" (byproducts past the machine's output slots are lost)
function limitItemOutputs(items:RecipeInOut[], count:number):RecipeInOut[] {
    let index = 0;
    return items.filter(item => item.type != RecipeIoType.ItemOutput || index++ < count);
}

const maceratorOutputSlots = [1, 1, 2, 3]; // LV, MV, HV, EV; IV and above have 4

const singleBlockMacerator:Machine = {
    ...singleBlockMachine,
    recipe: (recipe, choices, items) => limitItemOutputs(items, maceratorOutputSlots[recipe.voltageTier] ?? 4),
};

export function GetSingleBlockMachine(recipeType:RecipeType):Machine {
    if (recipeType.name == "Mass Fabrication")
        return singleBlockMachineWith22Overclock;
    if (recipeType.name == "Macerator")
        return singleBlockMacerator;
    return singleBlockMachine;
}

function steamMaceratorOutputs(recipe:RecipeModel, choices:{[key:string]:number}, items:RecipeInOut[]):RecipeInOut[] {
    return IsRecipeType(recipe, "Macerator") ? limitItemOutputs(items, 1) : items;
}

function IsRecipeType(recipe:RecipeModel, type:string):boolean {
    return recipe.recipe ? recipe.recipe.recipeType.name == type : false;
}

export const notImplementedMachine:Machine = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
    info: "Machine not implemented (Calculated as a singleblock)",
}

machines["Steam Compressor"] = machines["Steam Alloy Smelter"] = machines["Steam Extractor"] = machines["Steam Furnace"] = machines["Steam Forge Hammer"] = machines["Steam Macerator"] = {
    overclocker: NullOverclocker.instance,
    speed: 0.5,
    power: 0,
    parallels: 1,
    excludesRecipe: makeCompressorRecipeExcluder(0),
    recipe: steamMaceratorOutputs,
    info: "Steam machine: Steam consumption not calculated",
}

machines["High Pressure Steam Compressor"] = machines["High Pressure Steam Alloy Smelter"] = machines["High Pressure Steam Extractor"] = machines["High Pressure Steam Furnace"] = machines["High Pressure Steam Forge Hammer"] = machines["High Pressure Steam Macerator"] = {
    overclocker: NullOverclocker.instance,
    speed: 1,
    power: 0,
    parallels: 1,
    excludesRecipe: makeCompressorRecipeExcluder(0),
    recipe: steamMaceratorOutputs,
    info: "High pressure steam machine: Steam consumption not calculated",
}

machines["Steam Squasher"] = machines["Steam Separator"] = machines["Steam Presser"] = machines["Steam Grinder"] = machines["Steam Purifier"] = machines["Steam Blender"] = machines["Steam Fuser"] = machines["Steam Hearth"] = {
    overclocker: NullOverclocker.instance,
    speed: (recipe, choices) => choices.pressure == 1 ? 1.25 : 0.625,
    power: 0,
    parallels: 8,
    excludesRecipe: makeCompressorRecipeExcluder(0),
    recipe: steamMaceratorOutputs,
    info: "Steam multiblock machine: Steam consumption not calculated",
    choices: {
        pressure: {
            description: "Pressure",
            choices: ["Normal", "High"],
        },
    },
}

machines["Coke Oven"] = {
    overclocker: NullOverclocker.instance,
    speed: 1,
    power: 0,
    parallels: 1,
};

machines["Mass Solidifier"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3, // 100%, +5% per second while active, max 300%
    power: 0.8,
    parallels: (recipe) => (recipe.voltageTier + 1) * 10,
    info: "Assumes max speed (300%)",
};

const ExoFoundryModules = ["None", "Extra Casting Basins", "Streamlined Casters", "Power Efficient Subsystems", "Efficient Overclocking", "Universal Collapser", "Heliocast Reinforcement", "Hypercooler"];
const enum ExoModule { None, CastingBasins, StreamlinedCasters, PowerEfficient, EfficientOC, UniversalCollapser, Heliocast, Hypercooler }
const ExoFoundryCoolants = ["Super Coolant (+1 OC)", "SpaceTime (+2 OC)", "Molten Eternity (+3 OC)"];

// Mirrors FoundryData.checkSolidifierModules in GT5-Unofficial (gregtech/common/tileentities/machines/multi/foundry)
function exoFoundryStats(choices:{[key:string]:number}) {
    const all = [choices.module1, choices.module2, choices.module3, choices.module4];
    const firstEmpty = all.indexOf(ExoModule.None);
    const modules = firstEmpty < 0 ? all : all.slice(0, firstEmpty); // slots after an empty one are hidden in the UI
    const has = (m:ExoModule) => modules.includes(m);
    const count = (m:ExoModule) => modules.filter(x => x == m).length;
    let speedAdd = 0, speedMul = 1, euAdd = 0, euMul = 1, parallelAdd = 0, ocAdd = 0;
    parallelAdd += 12 * count(ExoModule.CastingBasins);
    speedAdd += 1.5 * count(ExoModule.StreamlinedCasters);
    for (let i = 0; i < count(ExoModule.PowerEfficient); i++) { euAdd -= 0.1; euMul *= 0.8; }
    if (has(ExoModule.EfficientOC)) ocAdd += 0.4; // unique module
    if (has(ExoModule.UniversalCollapser)) { euMul *= 4; speedMul *= 4; } // unique module
    // Pairs
    if (has(ExoModule.StreamlinedCasters) && has(ExoModule.CastingBasins)) { speedAdd += 0.8; parallelAdd += 8; }
    if (has(ExoModule.PowerEfficient) && has(ExoModule.EfficientOC)) { ocAdd += 0.1; euAdd -= 0.5; }
    const endPair = has(ExoModule.Hypercooler) && has(ExoModule.UniversalCollapser);
    if (endPair) { euMul *= 2; speedMul *= 2; }
    const hypercooler = has(ExoModule.Hypercooler);
    const eternityBlocked = hypercooler && choices.coolant == 2 && !endPair;
    return {
        speed: (1.5 + speedAdd) * speedMul,
        power: (1 + euAdd) * euMul,
        parallels: 16 + parallelAdd,
        ocDivisor: 2 + ocAdd,
        extraOverclocks: hypercooler && !eternityBlocked ? choices.coolant + 1 : 0,
        unlocksHighTier: has(ExoModule.UniversalCollapser) || has(ExoModule.Heliocast),
        randomHeliocast: count(ExoModule.Heliocast) >= 3,
        eternityBlocked,
    };
}

const exoModuleChoice = (n:number):Choice => ({description: `Module ${n}`, choices: ExoFoundryModules,
    visible: (choices) => n == 1 || choices[`module${n - 1}`] != ExoModule.None});

machines["Exo-Foundry"] = {
    overclocker: (recipe, choices) => {
        const divisor = exoFoundryStats(choices).ocDivisor;
        return new OverclockerFromClosure((recipeModel, overclockTiers) => {
            if (overclockTiers <= 0)
                return {overclockSpeed: 1, overclockPower: 1, perfectOverclocks: 0, overclockName: ""};
            return {
                overclockSpeed: Math.pow(divisor, overclockTiers),
                overclockPower: Math.pow(4 / divisor, overclockTiers),
                perfectOverclocks: 0,
                overclockName: divisor == 2 ? `OC x${overclockTiers}` : `${Math.round(divisor * 10) / 10}/4 OC x${overclockTiers}`,
            };
        });
    },
    speed: (recipe, choices) => exoFoundryStats(choices).speed,
    power: (recipe, choices) => exoFoundryStats(choices).power,
    parallels: (recipe, choices) => (recipe.voltageTier + 1) * exoFoundryStats(choices).parallels,
    extraOverclocks: (recipe, choices) => exoFoundryStats(choices).extraOverclocks,
    choices: {
        module1: exoModuleChoice(1), module2: exoModuleChoice(2), module3: exoModuleChoice(3), module4: exoModuleChoice(4),
        coolant: {description: "Hypercooler Coolant", choices: ExoFoundryCoolants, visible: (choices) => [choices.module1, choices.module2, choices.module3, choices.module4].includes(ExoModule.Hypercooler)},
    },
    info: (recipe, choices) => {
        const stats = exoFoundryStats(choices);
        const notes:string[] = [];
        if ((recipe.recipe?.gtRecipe?.voltageTier ?? 0) >= TIER_UIV && !stats.unlocksHighTier)
            notes.push("UIV+ recipes need Universal Collapser or Heliocast Reinforcement!");
        if (stats.eternityBlocked)
            notes.push("Eternity coolant needs Hypercooler + Universal Collapser!");
        if (stats.randomHeliocast)
            notes.push("Random Heliocast bonuses not calculated");
        return notes.join(" ");
    },
};

machines["Industrial 3D Copying Machine"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3,
    power: 0.75,
    parallels: (recipe) => (recipe.voltageTier + 1) * 16,
};

machines["L.A.T.E.X."] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 2,
    power: 0.85,
    parallels: (recipe, choices) => (recipe.voltageTier + 1) * 8 * (choices.singularity == 1 ? 2 : 1),
    choices: {singularity: {description: "Elastic Singularity", choices: ["No", "Yes"]}},
    info: "Rubber discount not calculated",
};

machines["Large Electric Compressor"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 2,
    power: 0.9,
    excludesRecipe: makeCompressorRecipeExcluder(0),
    parallels: (recipe) => (recipe.voltageTier + 1) * 2,
};

machines["Hot Isostatic Pressurization Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3.5, // 40% when overheated
    power: 0.75, // 110% when overheated
    parallels: (recipe) => (recipe.voltageTier + 1) * 4, // 1 per voltage tier when overheated
    excludesRecipe: makeCompressorRecipeExcluder(1),
    info: "Assumes it is not overheated"
};

machines["Pseudostable Black Hole Containment Field"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 5,
    power: 0.7,
    parallels: (recipe, choices) => {
        // TODO: 2x/4x when stability is BELOW 50/20
        return (recipe.voltageTier + 1) * 8;
    },
    excludesRecipe: makeCompressorRecipeExcluder(2),
    info: "Parallels depend on stability, which is not represented.",
};

machines["Bacterial Vat"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
    info: "Assumes perfect fill rate (x1001)",
    recipe: (recipe, choices, items) => {
        items = createEditableCopy(items);
        for (let i=0; i<items.length; i++) {
            let item = items[i];
            if ((item.type == RecipeIoType.FluidInput || item.type == RecipeIoType.FluidOutput) && item.goods instanceof Fluid) {
                item.amount = item.amount * 1001;
            }
        }
        return items;
    },
};

machines["Circuit Assembly Line"] = {
    overclocker: StandardOverclocker.onlyPerfect(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Component Assembly Line"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipeModel, choices) => {
        const recipeCoalTier = recipeModel.recipe?.gtRecipe?.MetadataByKey("coal_casing_tier") ?? 1;
        const actualCoalTier = choices.componentTier + 1;
        return Math.pow(2, actualCoalTier - recipeCoalTier);
    },
    power: 1,
    parallels: 1,
    enforceChoiceConstraints: (recipeModel, choices) => {
        const recipeCoalTier = recipeModel.recipe?.gtRecipe?.MetadataByKey("coal_casing_tier") ?? 1;
        choices.componentTier = Math.max(choices.componentTier, recipeCoalTier - 1);
    },
    choices: {
        componentTier: { 
            description: "Components Tier", 
            choices: voltageTier.slice(0, 13).map(v => v.name)
        }
    }
};

machines["Extreme Heat Exchanger"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Naquadah Fuel Refinery"] = {
    speed: 1,
    power: 1,
    parallels: (recipe, choices) => (choices.coils + 1) * 4,
    overclocker: (recipeModel, choices) => {
        const buildingTierCoil = choices.coils + 1;
        const recipeTierCoil = recipeModel.recipe?.gtRecipe?.MetadataByKey("nfr_coil_tier") ?? 1;
        const maxPerfectOverclocks = Math.max(0, buildingTierCoil - recipeTierCoil);
        return StandardOverclocker.onlyPerfect(maxPerfectOverclocks);
    },
    choices: {coils: {
        description: "Coils",
        choices: ["T1 Field Restriction Coil", "T2 Advanced Field Restriction Coil", "T3 Ultimate Field Restriction Coil", "T4 Temporal Field Restriction Coil"],
    }},
    enforceChoiceConstraints: (recipe, choices) => {
        const recipeTier = recipe.recipe?.gtRecipe?.MetadataByKey("nfr_coil_tier") ?? 1;
        choices.coils = Math.max(choices.coils, recipeTier - 1);
    }
};

machines["Neutron Activator"] = {
    speed: (recipe, choices) => Math.pow((1/0.9), (choices.speedingPipeCasing - 4)),
    power: 0,
    parallels: 1,
    overclocker: NullOverclocker.instance,
    choices: {speedingPipeCasing: {
        description: "Speeding Pipe Casing",
        min: 4,
    }},
    info: (recipeModel, choices) => {
        const nke = recipeModel.recipe?.gtRecipe?.MetadataByKey("nke_range") ?? 0;
        const nkeMin = nke % 10000;
        const nkeMax = Math.floor(nke / 10000);
        const nkeRange = nkeMax - nkeMin;
        const baseAverageEvPerEU = (10 + 20) / 2;
        const averageEvPerEU = baseAverageEvPerEU * Math.pow(0.95, choices.speedingPipeCasing - 4);
        const voltage = voltageTier[recipeModel.voltageTier].voltage;
        const averageEvPerTick = averageEvPerEU * voltage;
        const estimatedTicksToReachMinNke = nkeMin * 1000000 / averageEvPerTick;
        const estimatedTicksToReachMaxNke = nkeMax * 1000000 / averageEvPerTick;
        const estimatedTicksInRange = estimatedTicksToReachMaxNke - estimatedTicksToReachMinNke;
        return   "INFO: Power usage not calculated</br>"
               + "INFO: Requires " + nkeMin.toString() + "MeV. Estimated " + formatTicksAsTime(estimatedTicksToReachMinNke) + " to reach, " + formatTicksAsTime(estimatedTicksInRange) + " in range.";
    },
};

machines["Precise Auto-Assembler MT-3662"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => {
        return IsRecipeType(recipe, "Precise Assembler") ? 1 : 2;
    },
    power: 1,
    parallels: (recipe, choices) => {
        return Math.pow(2, choices.precisionTier) * 16;
    },
    choices: {precisionTier: {
        description: "Precision Tier",
        choices: ["Imprecise (MK-0)", "MK-I", "MK-II", "MK-III", "MK-IV"],
    }},
};


machines["Zyngen"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => 1 + choices.coilTier * 0.05,
    power: 1,
    parallels: (recipe, choices) => (recipe.voltageTier + 1) * choices.coilTier,
    choices: {coilTier: CoilTierChoice},
};

type Electrode = {
    name: string,
    speed: number,
    parallels: number,
    oc: number,
    power: number,
};

let Electrodes: Electrode[] = [
    { name: "Graphite",             speed: 2.0, parallels: 4,     oc: 2,    power: 1.0 },
    { name: "Tantalum",             speed: 4.0, parallels: 2,     oc: 4,    power: 1.2 },
    { name: "Molybdenum",           speed: 3.0, parallels: 16,    oc: 3,    power: 0.8 },
    { name: "Tungsten",             speed: 1.0, parallels: 128,   oc: 1,    power: 1.1 },
    { name: "Tungstensteel",        speed: 1.0, parallels: 256,   oc: 1,    power: 1.2 },
    { name: "Graphene",             speed: 2.0, parallels: 16,    oc: 2,    power: 1.0 },
    { name: "YBCO",                 speed: 6.0, parallels: 8,     oc: 6,    power: 0.8 },
    { name: "Netherite",            speed: 1.5, parallels: 64,    oc: 1.5,  power: 1.3 },
    { name: "Tritanium",            speed: 2.0, parallels: 48,    oc: 2,    power: 1.7 },
    { name: "Infinity",             speed: 1.0, parallels: 1,     oc: 1,    power: 1.0 },
    { name: "Hypogen",              speed: 1.0, parallels: 256,   oc: 1,    power: 1.5 },
    { name: "Neutronium Nanite",    speed: 2.0, parallels: 64,    oc: 2,    power: 2.0 },
    { name: "Transcendent Nanite",  speed: 4.0, parallels: 512,   oc: 4,    power: 2.0 },
    { name: "Universium Nanite",    speed: 8.0, parallels: 1024,  oc: 8,    power: 2.0 },
];

machines["Industrial Arc Furnace"] = {
    overclocker: (recipe, choices) => StandardOverclocker.onlyPerfect(MAX_OVERCLOCK, Electrodes[choices.electrode].oc),
    speed: (recipe, choices) => Electrodes[choices.electrode].speed,
    power: (recipe, choices) => Electrodes[choices.electrode].power,
    parallels: (recipe, choices) => Electrodes[choices.electrode].parallels,
    choices: {electrode: {description: "Electrode", choices: Electrodes.map(e => e.name)}},
    info: "Electrode special properties not implemented. Startup not implemented.",
};

machines["Large Scale Auto-Assembler v1.01"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 2,
};

function makeSpaceAssemblerRecipeExcluder(tier:number) {
    return (recipe:Recipe) => (recipe.gtRecipe?.MetadataByKey("space_elevator_module_tier") ?? 0) > tier;
}

machines["Space Assembler Module Mk-I"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 4,
    fixedVoltageTier: TIER_UHV + 1,
    excludesRecipe: makeSpaceAssemblerRecipeExcluder(1),
    info: "NOTE: overrides voltage tier"
};

machines["Space Assembler Module Mk-II"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 16,
    fixedVoltageTier: TIER_UIV + 2,
    excludesRecipe: makeSpaceAssemblerRecipeExcluder(2),
    info: "NOTE: overrides voltage tier"
};

machines["Space Assembler Module Mk-III"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 64,
    fixedVoltageTier: TIER_UXV + 3,
    excludesRecipe: makeSpaceAssemblerRecipeExcluder(3),
    info: "NOTE: overrides voltage tier"
};

let PipeItemCasingTierChoice: Choice = {
    description: "Item Pipe Casing Tier",
    choices: ["T1: Tin", "T2: Brass", "T3: Electrum", "T4: Platinum", "T5: Osmium", "T6: Quantium", "T7: Fluxed Electrum", "T8: Black Plutonium"],
}
let PipeFluidCasingTierChoice: Choice = {
    description: "Fluid Pipe Casing Tier",
    choices: ["T1: Bronze", "T2: Steel", "T3: Titanium", "T4: Tungstensteel"],
}
machines["Industrial Autoclave"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => 1.25 + choices.coilTier * 0.25,
    power: (recipe, choices) => 1 - 0.16 / 3 * (choices.pipeFluidCasingTier + 1),
    parallels: (recipe, choices) => choices.pipeCasingTier * 12 + 12,
    choices: {coilTier: CoilTierChoice, pipeCasingTier: PipeItemCasingTierChoice, pipeFluidCasingTier:PipeFluidCasingTierChoice},
};

function getEbfExcessHeat(recipe:RecipeModel, choices:{[key:string]:number}) {
    const recipeHeat = recipe.recipe?.gtRecipe?.specialValue ?? 0;
    const coilHeat = 1801 + choices.coilTier * 900;
    const voltageHeat = Math.max(0, recipe.voltageTier - TIER_MV) * 100;
    const actualHeat = coilHeat + voltageHeat;
    return actualHeat - recipeHeat;
}

function makeEbfOverclocker(recipe:RecipeModel, choices:{[key:string]:number}) {
    const excessHeat = getEbfExcessHeat(recipe, choices);
    const maxPerfectOverclocks = Math.max(0, Math.floor(excessHeat / 1800));
    return StandardOverclocker.perfectThenNormal(maxPerfectOverclocks);
}

function ebfPower(recipe:RecipeModel, choices:{[key:string]:number}) {
    const excessHeat = getEbfExcessHeat(recipe, choices);
    const energyReductions = Math.max(0, Math.floor(excessHeat / 900));
    return Math.pow(0.95, energyReductions);
}

// Raise the coil choice to the lowest coil that can reach the recipe heat (with the voltage heat bonus)
function enforceEbfCoils(recipe:RecipeModel, choices:{[key:string]:number}) {
    while (getEbfExcessHeat(recipe, choices) < 0 && choices.coilTier < CoilTierNames.length - 1)
        choices.coilTier++;
}

machines["Electric Blast Furnace"] = {
    overclocker: makeEbfOverclocker,
    speed: 1,
    power: ebfPower,
    parallels: 1,
    recipe: (recipe, choices, items) => {   
        for (let i=0; i<items.length; i++) {
            let item = items[i];
            if (item.type == RecipeIoType.FluidOutput && item.goods instanceof Fluid && 
                (item.goods.name == "CO2 Gas" || item.goods.name == "Sulfur Dioxide" || item.goods.name == "Carbon Monoxide")) {
                items = createEditableCopy(items);
                items[i].amount = choices.muffler * item.amount * 0.125;
                break;
            }
        }
        return items;
    },
    enforceChoiceConstraints: enforceEbfCoils,
    choices: {coilTier: CoilTierChoice, muffler: {description: "Muffler hatch", choices: ["LV (0%)", "MV (12.5%)", "HV (25%)", "EV (37.5%)", "IV (50%)", "LuV (62.5%)", "ZPM (75%)", "UV (87.5%)", "UHV (100%)"]}},
};

machines["Volcanus"] = {
    overclocker: makeEbfOverclocker,
    speed: 2.2,
    power: (recipe, choices) => ebfPower(recipe, choices) * 0.9,
    parallels: 8,
    choices: {coilTier: CoilTierChoice},
    enforceChoiceConstraints: enforceEbfCoils,
    info: "Blazing pyrotheum required (Not calculated)",
};

machines["Exothermic Hearth"] = {
    overclocker: makeEbfOverclocker,
    speed: 1,
    power: ebfPower,
    parallels: 512, // 256, multiplied up to 2x while heated
    choices: {coilTier: CoilTierChoice},
    enforceChoiceConstraints: enforceEbfCoils,
    info: "Assumes max parallel multiplier (2x after heating up)",
};

machines["Big Barrel Brewery"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1.5,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 4,
};

machines["TurboCan Pro"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 2,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 8,
};

machines["Ore Washing Plant"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 5,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 4,
};

machines["Industrial Chemical Bath"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 5,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 4,
};

machines["Oil Cracking Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: (recipe, choices) => 1 - Math.min(0.5, (choices.coilTier + 1) * 0.1),
    parallels: 1,
    choices: {coilTier: CoilTierChoice},
};

machines["Mega Oil Cracker"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: (recipe, choices) => Math.pow(0.9, choices.coilTier + 1),
    parallels: 256,
    choices: {coilTier: CoilTierChoice},
};

let ICFSawblades: {name:string, speed:number, power:number, parallels:number}[] = [
    {name: "Tungsten Titanium Carbide", speed: 2.5, power: 0.9, parallels: 2},
    {name: "Mysterious Crystal", speed: 3, power: 0.8, parallels: 3},
    {name: "Neutronium ", speed: 3.5, power: 0.7, parallels: 4},
    {name: "Transcendent Metal ", speed: 4.5, power: 0.6, parallels: 6},
]

machines["Industrial Cutting Factory"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => ICFSawblades[choices.sawblade].speed,
    power: (recipe, choices) => ICFSawblades[choices.sawblade].power,
    parallels: (recipe, choices) => ICFSawblades[choices.sawblade].parallels * (recipe.voltageTier + 1),
    choices: {sawblade: {description: "Sawblade", choices: ICFSawblades.map(s => s.name)}},
};

machines["Distillation Tower"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Dangote Distillus"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => IsRecipeType(recipe, "Distillation Tower") ? 3 : 2,
    power: (recipe, choices) => IsRecipeType(recipe, "Distillation Tower") ? 1 : 0.15,
    parallels: (recipe, choices) => IsRecipeType(recipe, "Distillation Tower") ? 12 : (recipe.voltageTier + 1) * 8,
};

machines["Mega Distillation Tower"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => IsRecipeType(recipe, "Distillation Tower") ? 1.5 : 2,
    power: (recipe, choices) => IsRecipeType(recipe, "Distillation Tower") ? 0.9 : 0.5,
    parallels: (recipe, choices) => IsRecipeType(recipe, "Distillation Tower") ? 256 : 1024,
    info: "Distillery mode assumes max tower height",
};

machines["Electric Implosion Compressor"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: (recipe, choices) => Math.pow(4, choices.containmentBlockTier),
    choices: {containmentBlockTier: {description: "Containment Block Tier", choices: ["Neutronium", "Infinity", "Transcendent Metal", "SpaceTime", "Universum"]}},
};

let electroMagnets:{name:string, speed:number, power:number, parallels:number}[] = [
    {name: "Iron Electromagnet", speed: 1.1, power: 0.8, parallels: 8},
    {name: "Steel Electromagnet", speed: 1.25, power: 0.75, parallels: 24},
    {name: "Neodymium Electromagnet", speed: 1.5, power: 0.7, parallels: 48},
    {name: "Samarium Electromagnet", speed: 2, power: 0.6, parallels: 96},
    {name: "Tengam Electromagnet", speed: 2.5, power: 0.5, parallels: 256},
]

machines["Magnetic Flux Exhibitor"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => electroMagnets[choices.electromagnet].speed,
    power: (recipe, choices) => electroMagnets[choices.electromagnet].power,
    parallels: (recipe, choices) => electroMagnets[choices.electromagnet].parallels,
    choices: {electromagnet: {description: "Electromagnet", choices: electroMagnets.map(m => m.name)}},
};

machines["Dissection Apparatus"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3,
    power: 0.85,
    parallels: (recipe, choices) => (choices.pipeCasingTier + 1) * 8,
    choices: {pipeCasingTier: PipeItemCasingTierChoice},
};

machines["Industrial Extrusion Machine"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3.5,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 6,
};

machines["Assembly Line"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

function laserOverclockCalculator(recipeModel:RecipeModel, overclockTiers:number): OverclockResult {
    const amperage = recipeModel.choices.inputAmperage;
    const availableEut = voltageTier[recipeModel.voltageTier].voltage * amperage;
    let currentEut = (recipeModel.recipe?.gtRecipe?.voltage || 32) * recipeModel.getItemInputCount();
    
    // We will need to limit to 1 per tick at most for AAL.
    const parallel = recipeModel.getItemInputCount();
    const durationTicks = (recipeModel.recipe?.gtRecipe?.durationTicks || Number.POSITIVE_INFINITY);

    let overclockSpeed = 1;
    let overclockPower = 1;

    const maxRegularOverclocks = recipeModel.voltageTier - (recipeModel.recipe?.gtRecipe?.voltageTier || TIER_LV);
    let regularOverclocks = 0;
    while (currentEut * 4 < availableEut && regularOverclocks < maxRegularOverclocks) {
        currentEut *= 4;
        overclockSpeed *= 2;
        overclockPower *= 2;
        regularOverclocks += 1;
    }

    let laserOverclocks = 0;
    while (true) {
        const multiplier = 4.0 + 0.3 * (laserOverclocks + 1);
        const potentialEU = currentEut * multiplier;
        const estimatedDurationTicks = durationTicks / Math.pow(2, laserOverclocks + regularOverclocks + 1);
        if (potentialEU >= availableEut) break;
        if (estimatedDurationTicks < parallel) break;

        currentEut = potentialEU;
        overclockSpeed *= 2;
        overclockPower *= multiplier / 2;
        laserOverclocks += 1;

        if (laserOverclocks + regularOverclocks > maxRegularOverclocks + (Math.log(amperage) / Math.log(4))) break;
    }

    let overclockNameParts = new Array();
    if (regularOverclocks > 0) {
        overclockNameParts.push("OC x" + regularOverclocks);
    }

    if (laserOverclocks > 0 ) {
        overclockNameParts.push("Laser OC x" + laserOverclocks);
    }

    // Display cap information if we're at the last possible overclock.
    const estimatedDurationTicks = durationTicks / Math.pow(2, laserOverclocks + regularOverclocks);
    if (estimatedDurationTicks / 2 < parallel) {
        overclockNameParts.push("1 tick cap");
    }

    return {
        overclockSpeed : overclockSpeed, 
        overclockPower : overclockPower, 
        perfectOverclocks : 0,
        overclockName : overclockNameParts.join(", ")
    };
};

machines["Advanced Assembly Line"] = {
    speed: 1,
    power: 1,
    overclocker: new OverclockerFromClosure(laserOverclockCalculator),
    parallels: (recipe) => recipe.getItemInputCount(),
    ignoreParallelLimit: true, // prevent parallel limitation as solver does not understand separate ampearage
    choices: {inputAmperage: {description: "Input Amperage", min: 16}},
    roundAfterParallels: true,
    info: "NOTE: Voltage determines the energy hatch voltage, not maximum voltage.",
};

let SolenoidTierChoice = {description: "Solenoid Tier", choices: ["MV", "HV", "EV", "IV", "LuV", "ZPM", "UV", "UHV", "UEV", "UIV", "UMV"]};

machines["Large Fluid Extractor"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => 1.5 + choices.coilTier * 0.1,
    power: (recipe, choices) => 0.80 * Math.pow(0.90, choices.coilTier),
    parallels: (recipe, choices) => (choices.solenoidTier + 2) * 8,
    choices: {coilTier: CoilTierChoice, solenoidTier: SolenoidTierChoice},
};

machines["Thermic Heating Device"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 2.2,
    power: 0.9,
    parallels: (recipe) => (recipe.voltageTier + 1) * 8,
};

machines["Furnace"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Multi Smelter"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: (recipe, choices) => {
        return 8 * Math.pow(2, choices.coilTier);
    },
    choices: {coilTier: CoilTierChoice},
    info: "Parallel amount needs testing!",
};

machines["Industrial Sledgehammer"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 2,
    power: 1,
    parallels: (recipe, choices) => (recipe.voltageTier + 1) * (choices.solenoidTier + 2) * 6,
    choices: {solenoidTier: SolenoidTierChoice},
};

machines["Nuclear Reactor"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Implosion Compressor"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Density^2"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 2,
    power: 1,
    parallels: (recipe) => Math.floor((recipe.voltageTier + 1) / 2) + 1,
};

machines["Large Chemical Reactor"] = {
    overclocker: StandardOverclocker.onlyPerfect(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Mega Chemical Reactor"] = {
    overclocker: StandardOverclocker.onlyPerfect(),
    speed: 1,
    power: 1,
    parallels: 256,
};

machines["Hyper-Intensity Laser Engraver"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3.5,
    power: 0.8,
    parallels: (recipe, choices) => Math.floor(Math.cbrt(choices.laserAmperage)),
    choices: {laserAmperage: {description: "Laser Amperage", min: 1}},
};

machines["Industrial Precision Lathe"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 4,
    power: 0.8,
    parallels: (recipe, choices) => (choices.itemPipeCasings + 1) * 8,
    choices: {itemPipeCasings:PipeItemCasingTierChoice}
};

machines["Industrial Maceration Stack"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => choices.upgradeChip == 1 ? 6.4 : 1.6,
    power: 1,
    parallels: (recipe, choices) => {
        const hasUpgrade = choices.upgradeChip == 1;
        const n = hasUpgrade ? 8 : 2;
        return n * (recipe.voltageTier + 1);
    },
    choices: {upgradeChip: {description: "Upgrade Chip", choices: ["No Upgrade", "Maceration Upgrade Chip"]}},
};

machines["Industrial Bending Machine"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 6,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 6,
};

machines["Industrial Forming Press"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 6,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 6,
};

machines["Nano Forge"] = {
    overclocker: (recipeModel, choices) => {
        // if ((mSpecialTier < 4 || recipe.mSpecialValue < 3) && mSpecialTier > recipe.mSpecialValue) {
        //     OCFactor = 4.0;
        // } else if (recipe.mSpecialValue == 3 && maxParallel > 1) {
        //     OCFactor = 4.0;
        // }
        // where specialValue is required tier, specialTier is building tier
        const neededTier = recipeModel.recipe?.gtRecipe?.MetadataByKey("nano_forge_tier") ?? 1;
        const buildingTier = choices.tier + 1;
        if ((buildingTier < 4 || neededTier < 3) && buildingTier > neededTier)
            return StandardOverclocker.onlyPerfect();
        else if (neededTier == 3 && choices.parallels > 1)
            return StandardOverclocker.onlyPerfect();
        return StandardOverclocker.onlyNormal();
    },
    speed: (recipe, choices) => {
        return (choices.tier == 3 && choices.parallels > 1) ? 1 / Math.pow(0.9999, choices.parallels) : 1;
    },
    power: 1,
    parallels: (recipe, choices) => choices.parallels,
    recipe: (recipe, choices, items) => {
        if (choices.tier < 3 || choices.parallels <= 1) {
            return items;
        }

        items = createEditableCopy(items);

        for (let i = 0; i < items.length; ++i) {
            let item = items[i];
            if (item.type == RecipeIoType.ItemOutput) {
                let naniteItem = createEditableCopy([item])[0];
                naniteItem.type = RecipeIoType.ItemInput;
                // Simulate needing 1 of an output nanite in the input to trigger parallels by
                // spreading the input over all parallels.
                naniteItem.amount = 1.0 / choices.parallels;
                naniteItem.slot = 0;
                items.push(naniteItem);
            }
        }

        let magmatterFluid : RecipeInOut = {
            type : RecipeIoType.FluidInput,
            goodsPtr : 0,
            goods : Repository.current.GetById<Fluid>("f:gregtech:molten.magmatter") as Fluid,
            slot : 0,
            // maxParallel = Math.max((int) (drainedMagmatter / (288 / GTUtility.powInt(2, 4 - recipe.mSpecialValue))), 1)
            // maxParallel = drainedMagmatter / (288 / GTUtility.powInt(2, 4 - recipe.mSpecialValue))
            // maxParallel * (288 / GTUtility.powInt(2, 4 - recipe.mSpecialValue)) = drainedMagmatter
            amount : choices.parallels * (288 / Math.pow(2, 4 - choices.tier)),
            probability : 1.0
        };
        items.push(magmatterFluid);

        return items;
    },
    choices: {
        tier: {description: "Tier", choices: ["T1 (Carbon Nanite)", "T2 (Neutronium Nanite)", "T3 (Transcendent Metal Nanite)", "T4 (Eternity Nanite)"]},
        parallels: {description: "Parallels", min: 1}
    },
    enforceChoiceConstraints: (recipeModel, choices) => {
        const tier = recipeModel.recipe?.gtRecipe?.MetadataByKey("nano_forge_tier") ?? 1;
        choices.tier = Math.max(choices.tier, tier - 1);

        if (choices.tier != 3) {
            choices.parallels = 1;
        }
    }
};

function makeCompressorRecipeExcluder(tier:number) {
    return (recipe:Recipe) => tier < (recipe.gtRecipe?.MetadataByKey("compression_tier") ?? 0);
}

machines["Neutronium Compressor"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 8,
    excludesRecipe: makeCompressorRecipeExcluder(0),
};

machines["Amazon Warehousing Depot"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => choices.tier + 2,
    power: 0.75,
    parallels: (recipe) => (recipe.voltageTier + 1) * 16,
    choices: {tier: PipeItemCasingTierChoice},
};

machines["PCB Factory"] = {
    overclocker: (recipe, choices) => {
        if (choices.cooling == 0)
            return NullOverclocker.instance;
        else if (choices.cooling >= 2)
            return StandardOverclocker.onlyPerfect();
        else
            return StandardOverclocker.onlyNormal();
    },
    speed: (recipe, choices) => 1/Math.pow(100/choices.traceSize, 2),
    power: (recipe, choices) => choices.cooling > 0 && choices.biochamber > 0 ? Math.sqrt(2) : 1,
    parallels: (recipe, choices) => {
        const nanites = choices.nanites;
        return Math.min(256, Math.ceil(Math.pow(nanites, 0.75)));
    },
    choices: {nanites: {description: "Nanites", min: 1}, 
        traceSize: {description: "Trace Size", min:50, max:200}, 
        biochamber: {description: "Biochamber", choices: ["No Biochamber", "Biochamber"]}, 
        cooling: {description: "Cooling", choices: ["No Cooling", "Liquid Cooling", "Thermosink Radiator"]},
    },
    recipe: (recipe, choices, items) => {
        items = createEditableCopy(items);
        let productionMultiplier = 100 / choices.traceSize;
        for (let i=0; i<items.length; i++) {
            let item = items[i];
            if (item.type == RecipeIoType.ItemOutput && item.goods instanceof Item) {
                item.amount = Math.floor(item.amount * productionMultiplier);
            }
        }
        return items;
    },
};

class DtpfCatalyst {
    tier: number;
    displayName: string;
    id: string;
    euPerLiter: number;
    residuePerLiter: number;

    constructor(tier: number, displayName: string, id: string, euPerLiter: number, residuePerLiter: number) {
        this.tier = tier;
        this.displayName = displayName;
        this.id = id;
        this.euPerLiter = euPerLiter;
        this.residuePerLiter = residuePerLiter;
    }
}

let DtpfCatalysts = [
    new DtpfCatalyst(0, "Crude", "f:gregtech:exciteddtcc", 14_514_983, 0.125),
    new DtpfCatalyst(1, "Prosaic", "f:gregtech:exciteddtpc", 66_768_460, 0.25),
    new DtpfCatalyst(2, "Resplendent", "f:gregtech:exciteddtrc", 269_326_451, 0.5),
    new DtpfCatalyst(3, "Exotic", "f:gregtech:exciteddtec", 1_073_007_393, 1.0),
    new DtpfCatalyst(4, "Stellar", "f:gregtech:exciteddtsc", 4_276_767_521, 2.0),
]

let DtpfCatalystById = Object.fromEntries(DtpfCatalysts.map(cat => [cat.id, cat]));

function findDtpfCatalyst(items:RecipeInOut[]) : DtpfCatalyst | undefined {
    for (let i=0; i<items.length; i++) {
        let item = items[i];
        if (item.type == RecipeIoType.FluidInput) {
            let id = (item.goods as Fluid).id;
            if (id in DtpfCatalystById) {
                return DtpfCatalystById[id];
            }
        }
    }
}

machines["Dimensionally Transcendent Plasma Forge"] = {
    overclocker: (recipe, choices) => {
        if (choices.convergence > 0)
            return StandardOverclocker.onlyPerfect();
        else
            return StandardOverclocker.onlyNormal();
    },
    speed: 1,
    power: 1, // GT: convergence only enables perfect overclocks, EU/t is not reduced
    recipe: (recipe, choices, items) => {
        items = createEditableCopy(items);

        let discount = choices.convergence > 0 ? 0.5 : (choices.discount == 0 ? 0.0 : 0.5);
        let appendedCatalyst: RecipeInOut | undefined;

        if (choices.convergence > 0) {
            // Logic based on https://github.com/GTNewHorizons/GT5-Unofficial/blob/bdfefcfc4f851a07303cfdde21c26767210ebf57/src/main/java/gregtech/common/tileentities/machines/multi/MTEPlasmaForge.java#L1035-L1041
            let amperage = recipe.recipe?.gtRecipe?.amperage || 1;
            let voltage = recipe.recipe?.gtRecipe?.voltage || TIER_LV;
            let machineConsumption = amperage * voltage * Math.pow(4, recipe.overclockTiers);
            let durationTicks = (recipe.recipe?.gtRecipe?.durationTicks || 1) / Math.pow(4, recipe.overclockTiers);
            let requiredCatalystEu = (Math.pow(2, recipe.overclockTiers) - 1) * machineConsumption * durationTicks;

            let recipeCatalyst = findDtpfCatalyst(items);
            let catalyst = recipeCatalyst || DtpfCatalysts[choices.catalyst];

            let requiredCatalystLiters = Math.floor(requiredCatalystEu / catalyst.euPerLiter); // int in GT
            let residueLiters = Math.floor(requiredCatalystLiters * catalyst.residuePerLiter);

            let transdimensionalAlignmentMatrixItem : RecipeInOut = {
                type : RecipeIoType.ItemInput,
                goodsPtr : 0,
                goods : Repository.current.GetById<Item>("i:gregtech:gt.metaitem.03:32758") as Item,
                slot : 0,
                amount : 0,
                probability : 1.0
            };

            let catalystFluid : RecipeInOut = { 
                type : RecipeIoType.FluidInput,
                goodsPtr : 0,
                goods : Repository.current.GetById<Fluid>(catalyst.id) as Fluid,
                slot : 0,
                amount : requiredCatalystLiters,
                probability : 1.0
            };

            let residueFluid : RecipeInOut = {
                type : RecipeIoType.FluidOutput,
                goodsPtr : 0,
                goods : Repository.current.GetById<Fluid>("f:gregtech:dimensionallytranscendentresidue") as Fluid,
                slot : 0,
                amount : residueLiters,
                probability : 1.0
            };

            items.push(transdimensionalAlignmentMatrixItem);
            if (recipeCatalyst) {
                // GT adds the extra catalyst to the recipe's own catalyst, then applies the discount
                let existing = items.find(item => item.type == RecipeIoType.FluidInput && (item.goods as Fluid).id == catalyst.id)!;
                existing.amount += requiredCatalystLiters;
            } else {
                // GT appends the chosen catalyst and halves it with integer division
                catalystFluid.amount = Math.floor(requiredCatalystLiters / 2);
                appendedCatalyst = catalystFluid;
                items.push(catalystFluid);
            }
            items.push(residueFluid);
        }

        if (discount > 0.0) {
            for (let i=0; i<items.length; i++) {
                let item = items[i];
                if (item.type == RecipeIoType.FluidInput && item !== appendedCatalyst) {
                    let id = (item.goods as Fluid).id;
                    if (id in DtpfCatalystById) {
                        item.amount = Math.round(item.amount * (1-discount));
                    }
                }
            }
        }

        return items;
    },
    parallels: 1,
    choices: {
        convergence: {
            description: "Convergence", choices: ["No Convergence", "Convergence"]
        },
        discount: {
            description: "Discount", choices: ["0%", "50%"]
        },
        catalyst: {
            description: "Catalyst", choices: DtpfCatalysts.map(cat => cat.displayName)
        },
    },
    enforceChoiceConstraints: (recipe, choices) => {
        if (choices.convergence > 0) {
            choices.discount = 1;
        }

        let catalyst = findDtpfCatalyst(recipe.recipe?.items || []);
        if (catalyst) {
            choices.catalyst = catalyst.tier;
        }
    }
};

machines["Bricked Blast Furnace"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Clarifier Purification Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Residual Decontaminant Degasser Purification Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Flocculation Purification Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Ozonation Purification Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["pH Neutralization Purification Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Extreme Temperature Fluctuation Purification Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Absolute Baryonic Perfection Purification Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
    info: "Machine not implemented",
};

machines["High Energy Laser Purification Unit"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
    info: "Machine not implemented",
};

machines["Pyrolyse Oven"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => (choices.coils + 1) * 0.5,
    power: 1,
    parallels: 1,
    choices: {coils: CoilTierChoice},
};

machines["Elemental Duplicator"] = {
    overclocker: StandardOverclocker.onlyPerfect(),
    speed: 2,
    power: 1,
    parallels: (recipe) => 8 * (recipe.voltageTier + 1),
};

machines["Research Station"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Boldarnator"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3,
    power: 0.75,
    parallels: (recipe) => (recipe.voltageTier + 1) * 8,
};

machines["Large Thermal Refinery"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => 2.5 * (1 + (choices.coilTier + 1) * 0.05),
    power: (recipe, choices) => 0.8 * Math.pow(0.95, choices.coilTier + 1),
    parallels: (recipe, choices) => (recipe.voltageTier + 1) * 8 + (choices.solenoidTier + 2) * 2,
    choices: {solenoidTier: SolenoidTierChoice, coilTier: CoilTierChoice},
};

machines["Transcendent Plasma Mixer"] = {
    overclocker: NullOverclocker.instance,
    speed: 1,
    power: 10,
    parallels: (recipe, choices) => choices.parallels,
    choices: {parallels: {description: "Parallels", min: 1}}
};

machines["Forge of the Gods"] = notImplementedMachine;

machines["Vacuum Freezer"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Endothermic Fridge"] = {
    overclocker: (recipe, choices) => StandardOverclocker.perfectThenNormal(choices.coolant),
    speed: 1.5, // speed bonus up to 1.5x after cooling down
    power: 1,
    parallels: 256,
    choices: {coolant: {description: "Coolant", choices: ["No Coolant", "Molten Infinity", "Molten SpaceTime", "Molten Eternity"]}},
    info: "Assumes max speed bonus. Coolant consumption not calculated.",
};

machines["Industrial Wire Factory"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => 1 +  0.5*(choices.tier + 1),
    power: 0.75,
    parallels: (recipe) => (recipe.voltageTier + 1) * 4,
    choices: {tier: PipeItemCasingTierChoice},
};

machines["Digester"] = {
    overclocker: StandardOverclocker.onlyPerfect(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Dissolution Tank"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Source Chamber"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
    info: "Output energy scales with EU/t up to the point shown in the recipe.",
};

machines["Target Chamber"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Alloy Blast Smelter"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Mega Alloy Blast Smelter"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => 1 / (1 - 0.05 * Math.max(0, choices.coilTier - 3)), // -5% recipe time per coil tier above TPV
    power: (recipe, choices) => Math.pow(0.95, Math.max(0, choices.coilTier - (recipe.recipe?.gtRecipe?.voltageTier ?? 0))), // -5% EU per coil tier above recipe tier
    parallels: 256,
    choices: {coilTier: CoilTierChoice},
    info: "Assumes matching glass tier.",
};

machines["Industrial Coke Oven"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: (recipe, choices) => 0.98 ** (choices.coilTier + 1), // -2% per coil tier, Cupronickel = tier 1
    parallels: (recipe, choices) => {
        let tier = choices.casingType == 1;
        let base = tier ? 32 : 16;
        let perSlice = tier ? 16 : 8;

        return base + ((choices.slices - 1) * perSlice);
    },
    choices: {
        casingType: {description: "Casing Type", choices: ["Heat Resistant Casings", "Heat Proof Casings"]},
        slices:{description: "Number of slices", min:1,max:999},
        coilTier: CoilTierChoice
    },
    enforceChoiceConstraints: (recipe, choices) => {
        if(choices.coilTier != 13 && choices.slices > 15){
            choices.slices = 15;
        }
    },
    info: "Eternal coils needed for more than 15 slices",
};

machines["Cryogenic Freezer"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3,
    power: 0.9,
    parallels: 16,
};


machines["Zhuhai Fishing Port"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: (recipe) => ((recipe.voltageTier + 1) + 1) * 2,
};

machines["Reactor Fuel Processing Plant"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Flotation Cell Regulator"] = {
    overclocker: StandardOverclocker.onlyPerfect(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["ExxonMobil Chemical Plant"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => {
        return choices.coilTier * 0.5 + 0.5;
    },
    power: 1,
    parallels: (recipe, choices) => (choices.pipeFluidCasingTier + 1) * 2,
    choices: {coilTier: CoilTierChoice,
        pipeFluidCasingTier:PipeFluidCasingTierChoice
    },
    recipe: (recipe, choices, items) => {
        if (choices.coilTier >= 10 && choices.pipeFluidCasingTier >= 3)
            return items;
        let catalystNumber = items.findIndex(item => item.type == RecipeIoType.ItemInput && item.goods instanceof Item && item.goods.name.endsWith("Catalyst"));
        if (catalystNumber == -1)
            return items;
        let catalystUsage = (1 - 0.2 * choices.pipeFluidCasingTier) / 50;
        items = createEditableCopy(items);
        items[catalystNumber].amount = catalystUsage;
        return items;
    }
};

machines["Liquid Fluoride Thorium Reactor"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Matter Fabrication CPU"] = {
    overclocker: StandardOverclocker.onlyPerfect(),
    speed: 1,
    power: 0.8,
    parallels: (recipe, choices) => {
        let scrap = recipe.recipe?.gtRecipe?.voltageTier == TIER_LV;
        return scrap ? 64 : 8 * (recipe.voltageTier + 1);
    },
};

machines["Molecular Transformer"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Industrial Centrifuge"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 3,
    power: 0.9,
    parallels: (recipe) => (recipe.voltageTier + 1) * 8,
    info: "Assumes max speed"
};

machines["Spinmatron-2737"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => 3 * (choices.mode == 1 ? 2 : 1),
    power: (recipe, choices) => 0.7 * (choices.mode == 2 ? 16 : 1),
    parallels: (recipe, choices) => Math.ceil(choices.sumTurbineTier * 4 * (choices.fuel == 1 ? 1.25 : 1) / (choices.mode == 2 ? 32 : 1)),
    choices: {
        mode: {description: "Mode", choices: ["Standard", "Light", "Heavy"]},
        sumTurbineTier: {description: "Sum Turbine Tier", min:1},
        fuel: {description: "Fuel", choices: ["Kerosene", "Biocatalysed Propulsion Fluid"]},
    }
};

machines["Utupu-Tanuri"] = {
    overclocker: (recipe, choices) => StandardOverclocker.perfectThenNormal(Math.floor(choices.heatIncrements / 2)),
    speed: 2.2,
    power: (recipe, choices) => 0.5 * Math.pow(0.95, choices.heatIncrements), // -5% EU per 900K above recipe heat
    parallels: 4,
    choices: {heatIncrements: {description: "Heat Difference Tiers", min: 0}},
    info: "Extracting heat difference from the recipe is not implemented.",
};

machines["Industrial Electrolyzer"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 2.8,
    power: 0.9,
    parallels: (recipe) => (recipe.voltageTier + 1) * 4,
};

machines["Industrial Mixing Machine"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: (recipe, choices) => 2 + choices.tier,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 8,
    choices: {tier: PipeItemCasingTierChoice},
};

machines["Nuclear Salt Processing Plant"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 2.5,
    power: 1,
    parallels: (recipe) => (recipe.voltageTier + 1) * 2,
};

machines["IsaMill Grinding Machine"] = {
    overclocker: StandardOverclocker.onlyPerfect(),
    speed: 1,
    power: 1,
    parallels: 1,
};

machines["Quantum Force Transformer"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: (recipe, choices) => choices.catalysts,
    recipe: (recipe, choices, items) => {
        const numOutputs = recipe.getOutputCount();
        if (numOutputs == 0) {
            return recipe.recipe?.items ?? [];
        }
        
        const focusTier = recipe.recipe?.gtRecipe?.MetadataByKey("qft_focus_tier") ?? 1;

        const baseProbability = 1.0 / numOutputs;
        
        items = createEditableCopy(recipe.recipe?.items || []);
        // NOTE: we rely on this matching the NEI order
        let j = 0;
        for (let i=0; i<items.length; i++) {
            let item = items[i];
            if (item.type == RecipeIoType.FluidOutput || item.type == RecipeIoType.ItemOutput) {
                let actualProbability = baseProbability;

                // Singular focusing
                if (choices.focusedOutput > 0) {
                    if (choices.focusedOutput == j + 1) {
                        // Increase due to singular focus
                        if (choices.shielding + 1 == focusTier) {
                            actualProbability += (baseProbability - baseProbability / 2.0) * (numOutputs - 1);
                        } else if (choices.shielding + 1 == focusTier + 1) {
                            actualProbability += (baseProbability - baseProbability / 4.0) * (numOutputs - 1);
                        } else if (choices.shielding + 1 >= focusTier + 2) {
                            actualProbability = 1.0;
                        }
                    } else {
                        // Decrease due to singular focus
                        if (choices.shielding + 1 == focusTier) {
                            actualProbability /= 2.0;
                        } else if (choices.shielding + 1 == focusTier + 1) {
                            actualProbability /= 4.0;
                        } else if (choices.shielding + 1 >= focusTier + 2) {
                            actualProbability = 0.0;
                        }
                    }
                }

                if (choices.focusedAll) {
                    if (choices.shielding + 1 == focusTier) {
                        actualProbability += (1.0 - actualProbability) / 4.0;
                    } else if (choices.shielding + 1 == focusTier + 1) {
                        actualProbability += (1.0 - actualProbability) / 3.0;
                    } else if (choices.shielding + 1 >= focusTier + 2) {
                        actualProbability += (1.0 - actualProbability) / 2.0;
                    }
                }

                item.probability = actualProbability;
                ++j;
            }
        }

        if (choices.focusedOutput > 0) {
            let neptuniumPlasmaFluid : RecipeInOut = {
                type : RecipeIoType.FluidInput,
                goodsPtr : 0,
                goods : Repository.current.GetById<Fluid>("f:miscutils:plasma.neptunium") as Fluid,
                slot : 0,
                amount : Math.floor(4 * (choices.shielding + 1) * Math.sqrt(choices.catalysts)),
                probability : 1.0
            };
            items.push(neptuniumPlasmaFluid);
        }

        if (choices.focusedAll) {
            let fermiumPlasmaFluid : RecipeInOut = {
                type : RecipeIoType.FluidInput,
                goodsPtr : 0,
                goods : Repository.current.GetById<Fluid>("f:miscutils:plasma.fermium") as Fluid,
                slot : 0,
                amount : Math.floor(4 * (choices.shielding + 1) * Math.sqrt(choices.catalysts)),
                probability : 1.0
            };
            items.push(fermiumPlasmaFluid);
        }

        return items;
    },
    choices: {
        catalysts: {description: "Catalysts", min: 1},
        shielding: {description: "Shielding", choices: ["Neutron", "Cosmic", "Infinity", "SpaceTime"]},
        manipulator: {description: "Manipulator", choices: ["Neutron", "Cosmic", "Infinity", "SpaceTime"]},
        focusedOutput: {description: "Focused Output", choices: ["None", "1", "2", "3", "4", "5", "6"]},
        focusedAll: {description: "Focus All", choices: ["No", "Yes"]}
    },    
    enforceChoiceConstraints: (recipe, choices) => {
        const focusTier = recipe.recipe?.gtRecipe?.MetadataByKey("qft_focus_tier") ?? 1;
        choices.manipulator = Math.max(choices.manipulator, focusTier - 1);

        if (choices.shielding + 1 < focusTier) {
            // Shielding not high enough to be able to focus.
            choices.focusedOutput = 0;
            choices.focusedAll = 0;
        } else {
            const numOutputs = recipe.getOutputCount();
            choices.focusedOutput = Math.min(choices.focusedOutput, numOutputs);
        }
    }
};

machines["Sparge Tower Controller"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 1,
    power: 1,
    parallels: 1,
};

let sawMultipliers = [0, 1, 2, 4];
let saplingsMultipliers = [0, 1, 4];
let leavesMultipliers = [0, 1, 2, 4];
let fruitsMultipliers = [0, 1];

machines["Tree Growth Simulator"] = {
    overclocker: NullOverclocker.instance,
    speed: 1,
    recipe: (recipe, choices, items) => {
        items = createEditableCopy(items);
        let tier = recipe.voltageTier + 1;
        let multiplier = (2 * tier * tier - 2 * tier + 5);
        for (let i=0; i<items.length; i++) {
            let item = items[i];
            if (item.type == RecipeIoType.ItemOutput && item.goods instanceof Item) {
                if (item.slot == 0)
                    item.amount = item.amount * sawMultipliers[choices.saw] * multiplier;
                if (item.slot == 1)
                    item.amount = item.amount * saplingsMultipliers[choices.saplings] * multiplier;
                if (item.slot == 2)
                    item.amount = item.amount * leavesMultipliers[choices.leaves] * multiplier;
                if (item.slot == 3)
                    item.amount = item.amount * fruitsMultipliers[choices.fruits] * multiplier;
            }
        }
        return items;
    },
    choices: {
        saw: {description: "Saw", choices: ["No saw", "Saw (x1)", "Buzzsaw (x2)", "Chainsaw (x4)"]},
        saplings: {description: "Saplings", choices: ["No grafter", "Branch cutter (x1)", "Grafter (x4)"]},
        leaves: {description: "Leaves", choices: ["No shears", "Shears (x1)", "Wire Cutter (x2)", "Automatic Snips (x4)"]},
        fruits: {description: "Fruits", choices: ["No knife", "Knife (x1)"]}
    },
    power: 1,
    parallels: 1,
};

machines["Draconic Evolution Fusion Crafter"] = {
    overclocker: (recipe, choices) => {
        const buildingTierCoil = choices.casings + 1;
        const recipeTierCoil = recipe.recipe?.gtRecipe?.MetadataByKey("defc_casing_tier") ?? 1;
        const maxPerfectOverclocks = Math.max(0, buildingTierCoil - recipeTierCoil);
        return StandardOverclocker.perfectThenNormal(maxPerfectOverclocks);
    },
    speed: 1,
    power: 1,
    parallels: 1,
    choices: {casings: {description:"Fusion casings", choices:["Bloody Ichorium", "Draconium", "Wyvern", "Awakened Draconium", "Chaotic"]}},
    enforceChoiceConstraints: (recipe, choices) => {
        const recipeTier = recipe.recipe?.gtRecipe?.MetadataByKey("defc_casing_tier") ?? 1;
        choices.casings = Math.max(choices.casings, recipeTier - 1);
    }
};

machines["Large Sifter"] = {
    overclocker: StandardOverclocker.onlyNormal(),
    speed: 5,
    power: 0.75,
    parallels: (recipe) => (recipe.voltageTier + 1) * 4,
};

function getFusionTier(recipe:Recipe): number {
    const cost = recipe.gtRecipe?.MetadataByKey("fusion_threshold") ?? 0;
    const plasmaTier = recipe.gtRecipe?.MetadataByKey("fog_plasma_tier") ?? 0;
    const costTier = getFusionTierByStartupCost(cost);
    const voltageTier = ((recipe.gtRecipe?.voltageTier ?? 0) - TIER_LUV + 1) || 0;
    return Math.max(plasmaTier, costTier, voltageTier);
}

function makeFusionOverclocker(fusionTier:number, overclockMultiplier:number) {
    return function (recipeModel:RecipeModel, choices:{[key:string]:number}) {
        const recipeTier = getFusionTier(recipeModel.recipe!);
        const maxOverclocks = fusionTier - recipeTier;
        return StandardOverclocker.onlyPerfect(maxOverclocks, overclockMultiplier);
    };
}

function makeFusionRecipeExcluder(tier:number) {
    return (recipe:Recipe) => {
        return tier < getFusionTier(recipe);
    };
}

machines["Fusion Control Computer Mk-I"] = {
    speed: 1,
    power: 1,
    parallels: 1,
    fixedVoltageTier: TIER_LUV,
    overclocker: makeFusionOverclocker(1, 2),
    excludesRecipe: makeFusionRecipeExcluder(1),
    info: "NOTE: overrides voltage tier"
};

machines["Fusion Control Computer Mk-II"] = {
    speed: 1,
    power: 1,
    parallels: 1,
    fixedVoltageTier: TIER_ZPM,
    overclocker: makeFusionOverclocker(2, 2),
    excludesRecipe: makeFusionRecipeExcluder(2),
    info: "NOTE: overrides voltage tier"
};

machines["Fusion Control Computer Mk-III"] = {
    speed: 1,
    power: 1,
    parallels: 1,
    fixedVoltageTier: TIER_UV,
    overclocker: makeFusionOverclocker(3, 2),
    excludesRecipe: makeFusionRecipeExcluder(3),
    info: "NOTE: overrides voltage tier"
};

machines["FusionTech Mk-IV"] = {
    speed: 1,
    power: 1,
    parallels: 1,
    fixedVoltageTier: TIER_UHV,
    overclocker: makeFusionOverclocker(4, 4),
    excludesRecipe: makeFusionRecipeExcluder(4),
    info: "NOTE: overrides voltage tier"
};

machines["FusionTech Mk-V"] = {
    speed: 1,
    power: 1,
    parallels: 1,
    fixedVoltageTier: TIER_UEV,
    overclocker: makeFusionOverclocker(5, 4),
    excludesRecipe: makeFusionRecipeExcluder(5),
    info: "NOTE: overrides voltage tier"
};

machines["Compact Fusion Computer Mk-I"] = {
    speed: 1,
    power: 1,
    parallels: 64,
    fixedVoltageTier: TIER_LUV + 3,
    overclocker: makeFusionOverclocker(1, 2),
    excludesRecipe: makeFusionRecipeExcluder(1),
    info: "NOTE: overrides voltage tier"
};

function getCompactFusionParallel(recipe:RecipeModel, tier:number) {
    const fusionTier = getFusionTier(recipe.recipe!);
    return (1 + tier - fusionTier) * 64;
}

machines["Compact Fusion Computer Mk-II"] = {
    speed: 1,
    power: 1,
    parallels: (recipe) => getCompactFusionParallel(recipe, 2),
    fixedVoltageTier: TIER_ZPM + 4,
    overclocker: makeFusionOverclocker(2, 2),
    excludesRecipe: makeFusionRecipeExcluder(2),
    info: "NOTE: overrides voltage tier"
};

machines["Compact Fusion Computer Mk-III"] = {
    speed: 1,
    power: 1,
    parallels: (recipe) => getCompactFusionParallel(recipe, 3),
    fixedVoltageTier: TIER_UV + 4,
    overclocker: makeFusionOverclocker(3, 2),
    excludesRecipe: makeFusionRecipeExcluder(3),
    info: "NOTE: overrides voltage tier"
};

machines["Compact Fusion Computer Mk-IV"] = {
    speed: 1,
    power: 1,
    parallels: (recipe) => getCompactFusionParallel(recipe, 4),
    fixedVoltageTier: TIER_UHV + 4,
    overclocker: makeFusionOverclocker(4, 4),
    excludesRecipe: makeFusionRecipeExcluder(4),
    info: "NOTE: overrides voltage tier"
};

machines["Compact Fusion Computer Mk-V"] = {
    speed: 1,
    power: 1,
    parallels: (recipe) => getCompactFusionParallel(recipe, 5),
    fixedVoltageTier: TIER_UEV + 5,
    overclocker: makeFusionOverclocker(5, 4),
    excludesRecipe: makeFusionRecipeExcluder(5),
    info: "NOTE: overrides voltage tier"
};

const EyeOfHarmonyTierNames = [
    "1 - Crude",
    "2 - Primitive",
    "3 - Stable",
    "4 - Advanced",
    "5 - Superb",
    "6 - Exotic",
    "7 - Perfect",
    "8 - Tipler",
    "9 - Gallifreyan"
]

function getEyeOfHarmonyRecipeTier(recipeModel : RecipeModel) : number {
    let planetItem = undefined;
    const items = recipeModel.recipe?.items;
    if (items === undefined)
        return 0;

    for (let i = 0; i < items.length; ++i) {
        const item = items[i];
        if (item.type == RecipeIoType.ItemInput) {
            planetItem = item;
            break;
        }
    }

    if (planetItem === undefined)
        return 0;

    // "Overworld", "T4: Venus", "T10: Deep Dark"
    const parts = (planetItem.goods as Item).name.split(":");
    if (parts.length == 2) {
        // Remove leading "T".
        return parseInt(parts[0].substring(1)) || 0;
    }

    return 0;
}

function getEyeOfHarmonySuccessRateWithPity(originalSuccessRate: number) : number {
    const boost = (1 - originalSuccessRate) * originalSuccessRate;
    if (originalSuccessRate < 1 && boost == 0)
        return originalSuccessRate;

    let chanceToHaveExactlyNAttempts = [0, originalSuccessRate];

    let currentSuccessChance = originalSuccessRate;
    while (currentSuccessChance < 1) {
        let currentFailChance = 1 - currentSuccessChance;
        currentSuccessChance += boost;
        let prob = currentFailChance * currentSuccessChance;
        chanceToHaveExactlyNAttempts.push(prob);
    }

    let expectedNumberOfAttempts = 0;
    for (let i = 1; i < chanceToHaveExactlyNAttempts.length; ++i) {
        expectedNumberOfAttempts += chanceToHaveExactlyNAttempts[i] * i;
    }

    return 1 / expectedNumberOfAttempts;
}

function getEyeOfHarmonySpeed(recipeModel: RecipeModel, choices: {[key:string]:number}) : number {
    const recipeTier = Math.min(getEyeOfHarmonyRecipeTier(recipeModel), 9);
    const compressionTier = choices.compression + 1;
    const tiersAbove = Math.max(0, compressionTier - recipeTier);

    const durationMultiplierFromDilation = Math.pow(0.5, choices.dilation);
    const durationMultiplierFromTier = Math.pow(0.97, tiersAbove);
    
    return 1 / (durationMultiplierFromDilation * durationMultiplierFromTier);
}

function getEyeOfHarmonyParallel(astralArrays: number) : number {
    if (astralArrays == 0)
        return 1;

    const parallelExponent = Math.floor(Math.log(8 * astralArrays) / Math.log(1.7))
    return Math.pow(2, parallelExponent);
}

machines["Eye of Harmony"] = {
    speed: getEyeOfHarmonySpeed,
    power: 1,
    parallels: (recipeModel, choices) => {
        return getEyeOfHarmonyParallel(choices.astralArrays);
    },
    overclocker: (recipeModel, choices) => {
        return StandardOverclocker.onlyNormal(choices.overclocks);
    },
    recipe: (recipeModel, choices, items) => {
        items = createEditableCopy(items);

        const recipeTier = Math.min(getEyeOfHarmonyRecipeTier(recipeModel), 9);

        const successPenalty = 0.0925 * choices.dilation;
        const successBoost = 0.05 * choices.stabilisation;
        const yieldPenalty = 0.05 * choices.stabilisation;
        const powerPenalty = 0.4 - 0.05 * choices.stabilisation;

        const baseSuccessChance = 1 - 0.05 * recipeTier;
        const rawSuccessChance = Math.max(0, baseSuccessChance - successPenalty + successBoost);
        const successChance = getEyeOfHarmonySuccessRateWithPity(rawSuccessChance);

        const basicFluidNeeded = 1e9 * (recipeTier + 1);

        for (let i = 0; i < items.length; ++i) {
            let item = items[i];
            if (item.type == RecipeIoType.ItemOutput || item.type == RecipeIoType.FluidOutput) {
                item.probability = successChance;
                item.amount *= 1 - yieldPenalty;
            } else if (item.type == RecipeIoType.FluidInput) {
                const fluid = item.goods as Fluid;
                if (choices.astralArrays) {
                    if (fluid.id == "f:gregtech:rawstarmatter") {
                        item.amount = (12.4 / 1e6) * basicFluidNeeded;
                    }
                } else {
                    if (fluid.id == "f:GalacticraftMars:hydrogen" || fluid.id == "f:GalacticraftMars:helium") {
                        item.amount = basicFluidNeeded;
                    }
                }
            } else if (item.type == RecipeIoType.ItemInput) {
                item.amount = 1;
            }
        }

        let spacetimeFluid : RecipeInOut = {
            type : RecipeIoType.FluidOutput,
            goodsPtr : 0,
            goods : Repository.current.GetById<Fluid>("f:gregtech:molten.spacetime") as Fluid,
            slot : 0,
            amount : rawSuccessChance * 14400 * Math.pow(2, recipeTier),
            probability : 1 - successChance
        };
        items.push(spacetimeFluid);

        const recipeDurationSeconds = (recipeModel.recipe?.gtRecipe?.durationSeconds || 1) / getEyeOfHarmonySpeed(recipeModel, choices);

        // TODO: either remove as we agreed not to calculate such things, or provide display via some means
        const parallel = getEyeOfHarmonyParallel(choices.astralArrays);
        console.info("Cycle duration: " + recipeDurationSeconds.toString() + "s. Success chance: " + (rawSuccessChance*100).toString() + "%. Parallel: " + parallel.toString() + ".");
        
        return items;
    },
    choices: {
        compression: {
            description: "Compression", choices: EyeOfHarmonyTierNames
        },
        dilation: {
            description: "Time Dilation", choices: EyeOfHarmonyTierNames
        },
        stabilisation: {
            description: "Stabilisation", choices: EyeOfHarmonyTierNames
        },
        astralArrays: {
            description: "Astral Arrays"
        },
        overclocks: {
            description: "Overclocks"
        }
    },
    fixedVoltageTier: TIER_UXV,
    enforceChoiceConstraints: (recipeModel, choices) => {
        const requiredTier = Math.min(getEyeOfHarmonyRecipeTier(recipeModel), 9);
        choices.compression = Math.max(choices.compression, requiredTier - 1);

        if (Number.isNaN(choices.astralArrays))
            choices.astralArrays = 0;
        else
            choices.astralArrays = Math.min(Math.max(choices.astralArrays, 0), 8637);
        
        if (Number.isNaN(choices.overclocks))
            choices.overclocks = 0;
        else
            choices.overclocks = Math.min(Math.max(choices.overclocks, 0), 24);
    },
    info: "NOTE: Power input/output not calculated"
}
