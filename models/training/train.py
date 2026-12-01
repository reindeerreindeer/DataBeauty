"""Rebuild the two browser weight files from original synthetic data. See ../MODELS.html."""

import base64
from collections import Counter
import json
import math
from pathlib import Path
import re
import unicodedata

import numpy as np
import torch
from torch import nn


OUTPUT = Path(__file__).resolve().parents[1]
SEED = 41017
TOKEN = re.compile(r"[a-z]+(?:'[a-z]+)?|[\u3400-\u9fff]|[0-9]+")


def reviews():
    # Original, manually labelled short feedback, ordered positive, neutral, negative.
    # Every phrase receives exactly the same wrappers within a language.
    data = json.loads((Path(__file__).with_name("reviews.json")).read_text("utf-8"))
    for language in data.values():
        for label, statements in enumerate(language["classes"]):
            for statement in statements.split("|"):
                for template in language["templates"]:
                    yield template.replace("{}", statement), label


def features(sentence):
    normalized = unicodedata.normalize("NFKC", sentence).lower().replace("’", "'").replace("‘", "'")
    tokens = ["#" if token.isdigit() else token for token in TOKEN.findall(normalized)[:256]]
    return {" ".join(tokens[start:start + size]) for size in (1, 2, 3) for start in range(len(tokens) - size + 1)}


def quantized(value):
    raw = value.detach().cpu().numpy()
    scale = max(float(np.abs(raw).max()) / 127, 1e-10)
    packed = np.rint(raw / scale).clip(-127, 127).astype("int8")
    return {"scale": scale, "data": base64.b64encode(packed.tobytes()).decode("ascii")}


def train_sentiment():
    samples = [(features(text), label) for text, label in reviews()]
    by_class = [Counter() for _ in range(3)]
    totals = Counter()
    for terms, label in samples:
        by_class[label].update(terms)
        totals[label] += 1
    frequency = sum(by_class, Counter())
    vocabulary = sorted((term for term in frequency if frequency[term] >= 3),
                        key=lambda term: (" " in term, -frequency[term], term))[:4500]
    lookup = {term: index + 1 for index, term in enumerate(vocabulary)}
    informative = []
    for index, term in enumerate(vocabulary):
        rates = [counter[term] / totals[label] for label, counter in enumerate(by_class)]
        if max(rates) / sum(rates) >= 0.62:
            informative.append(index)
    rows = [sorted(lookup[t] for t in terms if t in lookup) for terms, _ in samples]
    batch_input = torch.zeros((len(rows), max(map(len, rows))), dtype=torch.long)
    for index, ids in enumerate(rows):
        batch_input[index, :len(ids)] = torch.tensor(ids)
    labels = torch.tensor([label for _, label in samples])
    hidden = 12
    embedding = nn.Embedding(len(vocabulary) + 1, hidden, padding_idx=0)
    nn.init.normal_(embedding.weight, std=0.08)
    with torch.no_grad():
        embedding.weight[0].zero_()
    bias = nn.Parameter(torch.zeros(hidden))
    output = nn.Linear(hidden, 3)
    optimizer = torch.optim.Adam([embedding.weight, bias, *output.parameters()], lr=0.012)
    loss = nn.CrossEntropyLoss(weight=torch.tensor([len(samples) / (3 * totals[i]) for i in range(3)]),
                               label_smoothing=0.075)
    for _ in range(45):
        for selected in torch.randperm(len(rows)).split(72):
            ids = batch_input[selected]
            ids = ids.masked_fill(torch.rand(ids.shape) < 0.23, 0)
            pooled = embedding(ids).sum(dim=1) / (ids != 0).sum(dim=1, keepdim=True).clamp_min(1).sqrt()
            logits = output(torch.tanh(pooled + bias))
            objective = loss(logits, labels[selected])
            optimizer.zero_grad()
            objective.backward()
            optimizer.step()
    print(f"sentiment: {len(samples)} labelled template sentences; {len(vocabulary)} features")
    return {"id": "db-review-mlp-v1", "architecture": "ngram-tanh-softmax", "hidden": hidden,
            "vocabulary": vocabulary, "informative": informative, "embedding": quantized(embedding.weight[1:]),
            "bias": bias.detach().tolist(), "output": output.weight.detach().tolist(),
            "outputBias": output.bias.detach().tolist()}


def noisy_patches(random, count):
    # Smooth fields, step edges, and fine alternating textures. The regression target is
    # the clean centre. Each patch receives an independent noise scale and sampling grid.
    grid_y, grid_x = np.mgrid[-1:2, -1:2].reshape(2, 1, 9)
    base = random.uniform(0.1, 0.9, (count, 1))
    dx, dy = random.uniform(-0.07, 0.07, (2, count, 1))
    clean = base + dx * grid_x + dy * grid_y
    theta = random.uniform(0, 2 * math.pi, (count, 1))
    edges = np.cos(theta) * grid_x + np.sin(theta) * grid_y > random.uniform(-1.3, 1.3, (count, 1))
    kind = random.random((count, 1))
    pattern = np.where(kind < 0.40, edges, np.where(kind < 0.50, (grid_x + grid_y) % 2 != 0, False))
    clean = np.clip(clean + pattern * random.uniform(-0.68, 0.68, (count, 1)), 0, 1)
    sigma = random.uniform(0, 30 / 255, (count, 1))
    noisy = np.rint(np.clip(clean + random.normal(size=(count, 9)) * sigma, 0, 1) * 255) / 255
    centre = noisy[:, 4:5]
    neighbors = noisy[:, [0, 1, 2, 3, 5, 6, 7, 8]]
    return torch.from_numpy((neighbors - centre).astype("float32")), torch.from_numpy((clean[:, 4] - centre[:, 0]).astype("float32"))


def train_denoise():
    # Shared one-hidden-layer ReLU network on the eight neighbour differences.
    # Odd symmetry and subtracting the value at zero preserve constant patches exactly.
    torch.manual_seed(SEED + 1)
    random = np.random.default_rng(SEED + 1)
    slope = nn.Parameter(torch.ones(7))
    bias = nn.Parameter(-torch.tensor([0.0, 0.025, 0.055, 0.10, 0.17, 0.30, 0.55]))
    readout = nn.Parameter(torch.randn(7) * 0.03)
    optimizer = torch.optim.Adam([slope, bias, readout], lr=0.008)
    for _ in range(850):
        difference, target = noisy_patches(random, 256)
        hidden = torch.relu(difference.abs().unsqueeze(-1) * slope + bias) - torch.relu(bias)
        correction = ((hidden @ readout) * difference.sign()).mean(dim=1)
        loss = torch.mean((correction - target) ** 2)
        optimizer.zero_grad()
        loss.backward()
        optimizer.step()
    print("denoise: 217600 generated 3x3 patches")
    return {"id": "db-patch-denoise-v1", "architecture": "shared-difference-relu", "slope": slope.detach().tolist(),
            "bias": bias.detach().tolist(), "readout": readout.detach().tolist()}


def save(kind, weights):
    payload = json.dumps(weights, separators=(",", ":"), ensure_ascii=False)
    # Classic data scripts also load on file://, where browsers restrict fetching local JSON.
    script = ('// Original DataBeauty model weights. License and provenance: ./MODELS.html\n'
              '(function (root, weights) {\n  "use strict";\n'
              '  if (typeof module === "object" && module.exports) module.exports = weights;\n'
              '  else (root.DataBeautyModelWeights ||= Object.create(null))["' + kind + '"] = weights;\n'
              '})(globalThis, ' + payload + ');\n')
    path = OUTPUT / (weights["id"] + ".js")
    path.write_bytes(script.encode("utf-8"))
    print(f"{path.name}: {path.stat().st_size} bytes")


if __name__ == "__main__":
    torch.manual_seed(SEED)
    torch.set_num_threads(1)
    torch.use_deterministic_algorithms(True)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    save("sentiment", train_sentiment())
    save("denoise", train_denoise())
