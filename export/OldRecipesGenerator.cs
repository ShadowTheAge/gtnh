using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using Source.Data;

namespace export;

public class OldRecipesGenerator
{
    private static readonly HashSet<string> ExistingItems = new HashSet<string>();

    private static string RemapId(string id)
    {
        if (!ExistingItems.Contains(id))
        {
            var parts = id.Split(':');
            if (parts.Length < 2)
                return id;
            parts[1] = "gregtech";
            var combined = string.Join(':', parts);
            if (ExistingItems.Contains(combined))
                return combined;
        }
        return id;
    }
    
    private static Span<int> ReadSlice(Span<int> data, int pointer)
    {
        var target = data[pointer];
        var length = data[target];
        return data.Slice(target + 1, length);
    }

    private static string ReadString(Span<byte> data, Span<int> intData, int pointer)
    {
        var target = intData[pointer];
        var length = intData[target];
        var slice = data.Slice((target + 1) * 4, length);
        return Encoding.UTF8.GetString(slice);
    }
    
    // One consumed input or one output of a recipe. Non-consumed inputs (amount 0) are ignored, as before.
    private readonly record struct Entry(bool output, string id, int amount);

    private static void AddEntries<T>(List<Entry> list, RecipeInput<T>[] inputs) where T : GoodsOrDict
    {
        foreach (var input in inputs)
            if (input.amount > 0)
                list.Add(new Entry(false, input.goods.id, input.amount));
    }

    private static void AddEntries<T>(List<Entry> list, RecipeProduct<T>[] outputs) where T : Goods
    {
        foreach (var output in outputs)
            list.Add(new Entry(true, output.goods.id, output.amount));
    }

    // Matching keys. Entries are sorted so that a different slot order does not prevent a match.
    //   full    type + inputs + outputs with amounts
    //   items   type + inputs + outputs without amounts
    //   inputs  type + inputs without amounts   (used only if exactly one new recipe has it)
    //   outputs type + outputs without amounts  (used only if exactly one new recipe has it)
    private static List<Entry> Sorted(List<Entry> entries) =>
        entries.OrderBy(e => e.output).ThenBy(e => e.id, StringComparer.Ordinal).ThenBy(e => e.amount).ToList();

    private static string Key(string type, IEnumerable<Entry> entries, bool withAmounts) =>
        type + "\n" + string.Join("\n", entries.Select(e => (e.output ? "o:" : "i:") + e.id + (withAmounts ? "*" + e.amount : "")));

    private static void AddToIndex(Dictionary<string, List<Recipe>> index, string key, Recipe recipe)
    {
        if (!index.TryGetValue(key, out var list))
            index[key] = list = new List<Recipe>();
        list.Add(recipe);
    }

    // For the amounts-insensitive match: prefer the candidate whose amounts are closest to the old recipe.
    private static double AmountDistance(List<Entry> oldSorted, List<Entry> newSorted)
    {
        var distance = 0.0;
        for (var i = 0; i < Math.Min(oldSorted.Count, newSorted.Count); i++)
            distance += Math.Abs(Math.Log(Math.Max(1, oldSorted[i].amount)) - Math.Log(Math.Max(1, newSorted[i].amount)));
        return distance;
    }

    public static void PopulateOldRecipes(Repository repository, string oldDataBin)
    {
        Console.WriteLine("Calculating recipe remaps...");
        using var fs = File.OpenRead(oldDataBin);
        using var unpacked = new MemoryStream();
        using var zip = new GZipStream(fs, CompressionMode.Decompress);
        zip.CopyTo(unpacked);
        var dataBin = new Span<byte>(unpacked.GetBuffer(), 0, (int)unpacked.Length);
        var intBuffer = MemoryMarshal.Cast<byte, int>(dataBin);
        var allRecipes = ReadSlice(intBuffer, 5);
        var dataVersion = intBuffer[0];
        var recipeIdOffset = dataVersion == 6 ? 0 : 4;
        
        ExistingItems.Clear();
        foreach (var item in repository.items)
            ExistingItems.Add(item.id);
        foreach (var fluid in repository.fluids)
            ExistingItems.Add(fluid.id);

        var recipesById = new Dictionary<string, Recipe>();
        var sortedEntries = new Dictionary<Recipe, List<Entry>>();
        var byFull = new Dictionary<string, List<Recipe>>();
        var byItems = new Dictionary<string, List<Recipe>>();
        var byInputs = new Dictionary<string, List<Recipe>>();
        var byOutputs = new Dictionary<string, List<Recipe>>();
        foreach (var recipe in repository.recipes)
        {
            recipesById[recipe.id] = recipe;
            var entries = new List<Entry>();
            AddEntries(entries, recipe.itemInputs);
            AddEntries(entries, recipe.oreDictInputs);
            AddEntries(entries, recipe.fluidInputs);
            AddEntries(entries, recipe.itemOutputs);
            AddEntries(entries, recipe.fluidOutputs);
            var sorted = Sorted(entries);
            sortedEntries[recipe] = sorted;
            var type = recipe.recipeType.name;
            AddToIndex(byFull, Key(type, sorted, true), recipe);
            AddToIndex(byItems, Key(type, sorted, false), recipe);
            AddToIndex(byInputs, Key(type, sorted.Where(e => !e.output), false), recipe);
            AddToIndex(byOutputs, Key(type, sorted.Where(e => e.output), false), recipe);
        }

        var missingRecipes = 0;
        int matchedFull = 0, matchedItems = 0, matchedInputs = 0, matchedOutputs = 0, matchedRenamedType = 0;
        var remappedRecipes = new Dictionary<string, Recipe>();

        Recipe Match(string type, List<Entry> sorted)
        {
            if (byFull.TryGetValue(Key(type, sorted, true), out var full))
            {
                matchedFull++;
                return full[0];
            }
            if (byItems.TryGetValue(Key(type, sorted, false), out var sameItems))
            {
                matchedItems++;
                return sameItems.MinBy(r => AmountDistance(sorted, sortedEntries[r]));
            }
            // A recipe with the same consumed inputs in the same machine is the same in-game recipe with changed outputs,
            // and one with the same outputs had an ingredient changed. Only accept these when the match is unique.
            if (sorted.Any(e => !e.output) && byInputs.TryGetValue(Key(type, sorted.Where(e => !e.output), false), out var sameInputs) && sameInputs.Count == 1)
            {
                matchedInputs++;
                return sameInputs[0];
            }
            if (sorted.Any(e => e.output) && byOutputs.TryGetValue(Key(type, sorted.Where(e => e.output), false), out var sameOutputs) && sameOutputs.Count == 1)
            {
                matchedOutputs++;
                return sameOutputs[0];
            }
            return null;
        }

        void AddRemap(string id, Recipe to)
        {
            remappedRecipes[id] = to;
            repository.remaps.Add(new RecipeRemap {from = id, to = to});
        }

        var unmatched = new List<(string id, string type, List<Entry> sorted)>();
        foreach (var recipe in allRecipes)
        {
            var id = ReadString(dataBin, intBuffer, recipe + recipeIdOffset);
            if (recipesById.ContainsKey(id))
                continue;

            var recipeTypePtr = intBuffer[recipe + recipeIdOffset + 2];
            var recipeIoList = ReadSlice(intBuffer, recipe + recipeIdOffset + 1);
            var type = ReadString(dataBin, intBuffer, recipeTypePtr);
            var entries = new List<Entry>();
            for (var i = 0; i < recipeIoList.Length; i+=5)
            {
                var ioType = recipeIoList[i]; // 0-2: item/oredict/fluid input, 3-4: item/fluid output
                var goods = recipeIoList[i + 1];
                var amount = recipeIoList[i + 3];
                if (amount > 0 || ioType >= 3)
                    entries.Add(new Entry(ioType >= 3, RemapId(ReadString(dataBin, intBuffer, goods + 4)), amount));
            }
            var sorted = Sorted(entries);

            var existingRecipe = Match(type, sorted);
            if (existingRecipe != null)
                AddRemap(id, existingRecipe);
            else
                unmatched.Add((id, type, sorted));
        }

        // Recipe type renames (e.g. GT renamed the "Coke Oven" map to "Industrial Coke Oven" in 2.9.3).
        // If most unmatched recipes of an old type match exactly, by content, recipes of one other new type, treat that as a rename.
        var byContent = new Dictionary<string, List<Recipe>>();
        foreach (var (recipe, sorted) in sortedEntries)
            AddToIndex(byContent, Key("", sorted, true), recipe);
        var typeRenames = new Dictionary<string, string>();
        foreach (var group in unmatched.GroupBy(x => x.type))
        {
            var votes = group
                .SelectMany(x => (byContent.GetValueOrDefault(Key("", x.sorted, true)) ?? new List<Recipe>()).Select(r => r.recipeType.name).Distinct())
                .Where(t => t != group.Key)
                .GroupBy(t => t).Select(g => (type: g.Key, count: g.Count())).OrderByDescending(x => x.count).FirstOrDefault();
            if (votes.type != null && votes.count >= 3 && votes.count * 2 >= group.Count())
            {
                typeRenames[group.Key] = votes.type;
                Console.WriteLine($"Detected recipe type rename: \"{group.Key}\" -> \"{votes.type}\" ({votes.count} of {group.Count()} unmatched recipes)");
            }
        }

        foreach (var (id, type, sorted) in unmatched)
        {
            var existingRecipe = typeRenames.TryGetValue(type, out var renamed) ? Match(renamed, sorted) : null;
            if (existingRecipe != null)
            {
                matchedRenamedType++;
                AddRemap(id, existingRecipe);
            }
            else
            {
                missingRecipes++;
            }
        }
        var newRemaps = matchedFull + matchedItems + matchedInputs + matchedOutputs;

        var oldRemaps = 0;
        if (dataVersion >= 4)
        {
            var oldRemap = ReadSlice(intBuffer, 7);
            foreach (var remap in oldRemap)
            {
                var idFrom = ReadString(dataBin, intBuffer, remap);
                var idTo = ReadString(dataBin, intBuffer, intBuffer[remap+1] + recipeIdOffset);

                var recipeTo = recipesById.GetValueOrDefault(idTo) ?? remappedRecipes.GetValueOrDefault(idTo);
                if (recipeTo == null)
                    continue;
                remappedRecipes[idFrom] = recipeTo;
                repository.remaps.Add(new RecipeRemap {from = idFrom, to = recipeTo});
                oldRemaps++;
            }
        }
        
        Console.WriteLine($"Missing recipes: {missingRecipes}, Remapped recipes: {newRemaps} (exact {matchedFull}, amounts changed {matchedItems}, same inputs {matchedInputs}, same outputs {matchedOutputs}; {matchedRenamedType} of them via renamed recipe types), Old remaps: {oldRemaps}");
    }
}