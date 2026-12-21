package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"strings"

	scriptlib "github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

type claimRequest struct {
	ArkPSBT, CheckpointPSBT string
	PrevRaw, Operator       hexBytes
	PrevVout                uint32
	DropParentPacket        bool
	RequireSignatures       bool
}

type ledgerRequest struct {
	claimRequest
	Header, Miner hexBytes
	Slot          *uint32
	Reserve       bool
}

func (r ledgerRequest) verifyCredit(w wire.TxWitness, key []byte, cp, ark *psbt.Packet) error {
	proofLen := 224
	if r.Reserve {
		proofLen = 32
		if r.Slot == nil || *r.Slot >= 2 {
			return fmt.Errorf("expected reserve slot 0 or 1")
		}
	}
	if len(w) != 5 || len(w[0]) != proofLen {
		return fmt.Errorf("expected a ledger credit witness with a %d-byte proof", proofLen)
	}
	if len(r.Header) != 80 || !bytes.Equal(w[2], r.Header[:76]) || !bytes.Equal(w[1], r.Header[76:]) {
		return fmt.Errorf("ledger credit header differs from the submitted share")
	}
	if len(r.Miner) != 32 || !bytes.Equal(w[3], r.Miner) {
		return fmt.Errorf("ledger credit miner differs from the submitted share")
	}
	if r.Slot == nil || *r.Slot >= 128 {
		return fmt.Errorf("expected share slot 0 to 127")
	}
	var slot []byte
	if *r.Slot != 0 {
		slot = []byte{byte(*r.Slot)}
	}
	if !bytes.Equal(w[4], slot) {
		return fmt.Errorf("ledger credit slot differs from the submitted share")
	}
	leaf := append(append([]byte{txscript.OP_DATA_32}, key...), txscript.OP_CHECKSIG)
	if !bytes.Equal(ark.Inputs[0].TaprootLeafScript[0].Script, leaf) {
		return fmt.Errorf("ledger requires an operator-only Arkade leaf")
	}
	for _, p := range []*psbt.Packet{cp, ark} {
		in := &p.Inputs[0]
		if len(in.TaprootScriptSpendSig) != 1 || !bytes.Equal(in.TaprootScriptSpendSig[0].XOnlyPubKey, key) ||
			len(in.TaprootKeySpendSig) != 0 || len(in.PartialSigs) != 0 {
			return fmt.Errorf("ledger requires only the tweaked operator signature on each transaction")
		}
	}
	return nil
}

type claimResult struct {
	result
	Txid               string `json:"txid,omitempty"`
	CheckpointTxid     string `json:"checkpointTxid,omitempty"`
	SignaturesVerified bool   `json:"signaturesVerified,omitempty"`
}

// The Arkade input directly spends the checkpoint. State packets and the
// covenant's original script come from the VTXO that funded the checkpoint.
type claimPrevouts struct {
	prevouts
	parent *wire.MsgTx
	source *wire.TxOut
}

func (p claimPrevouts) FetchPrevOutArkTx(op wire.OutPoint) *wire.MsgTx {
	if p.prevouts[op] == nil {
		return nil
	}
	return p.parent
}

func (p claimPrevouts) FetchVtxoPrevOutPkScript(op wire.OutPoint) []byte {
	if p.prevouts[op] == nil {
		return nil
	}
	return p.source.PkScript
}

func sameOutput(a, b *wire.TxOut) bool {
	return a != nil && b != nil && a.Value == b.Value && bytes.Equal(a.PkScript, b.PkScript)
}

func verifyClaimSignatures(p *psbt.Packet) error {
	for _, s := range p.Inputs[0].TaprootScriptSpendSig {
		if s.SigHash != txscript.SigHashDefault && s.SigHash != txscript.SigHashAll {
			return fmt.Errorf("signature must commit to all inputs and outputs")
		}
	}
	op := p.UnsignedTx.TxIn[0].PreviousOutPoint
	signed, err := scriptlib.VerifyTapscriptSigs(p, prevouts{op: p.Inputs[0].WitnessUtxo})
	if err != nil {
		return err
	}
	if len(signed) != 1 || signed[0] != 0 {
		return fmt.Errorf("missing tapscript signatures")
	}
	return nil
}

func claimSpend(encoded string, prev *wire.MsgTx, vout uint32) (*psbt.Packet, error) {
	p, err := psbt.NewFromRawBytes(strings.NewReader(encoded), true)
	if err != nil {
		return nil, err
	}
	if len(p.Inputs) != 1 || len(p.UnsignedTx.TxIn) != 1 {
		return nil, fmt.Errorf("expected exactly one input")
	}
	op := p.UnsignedTx.TxIn[0].PreviousOutPoint
	if op.Index != vout || op.Hash != prev.TxHash() || vout >= uint32(len(prev.TxOut)) {
		return nil, fmt.Errorf("wrong previous outpoint")
	}
	in := p.Inputs[0]
	if !sameOutput(in.WitnessUtxo, prev.TxOut[vout]) {
		return nil, fmt.Errorf("wrong witness UTXO")
	}
	if len(in.TaprootLeafScript) != 1 || in.TaprootLeafScript[0] == nil ||
		in.TaprootLeafScript[0].LeafVersion != txscript.BaseLeafVersion {
		return nil, fmt.Errorf("expected one tapscript leaf")
	}
	if err := arkade.VerifyTaprootLeafCommitment(in.WitnessUtxo.PkScript, in.TaprootLeafScript[0]); err != nil {
		return nil, err
	}
	return p, nil
}

func evaluateClaim(r ledgerRequest, ledger bool) (claimResult, error) {
	var res claimResult
	operator, err := schnorr.ParsePubKey(r.Operator)
	if err != nil {
		return res, fmt.Errorf("operator: %w", err)
	}
	parent := new(wire.MsgTx)
	reader := bytes.NewReader(r.PrevRaw)
	if err := parent.Deserialize(reader); err != nil {
		return res, fmt.Errorf("previous transaction: %w", err)
	}
	if reader.Len() != 0 {
		return res, fmt.Errorf("trailing previous transaction data")
	}
	cp, err := claimSpend(r.CheckpointPSBT, parent, r.PrevVout)
	if err != nil {
		return res, fmt.Errorf("checkpoint: %w", err)
	}
	source := parent.TxOut[r.PrevVout]
	cpTx := cp.UnsignedTx
	res.CheckpointTxid = cpTx.TxID()
	if len(cpTx.TxOut) != 2 || !sameOutput(cpTx.TxOut[1], txutils.AnchorOutput()) ||
		cpTx.TxOut[0].Value != source.Value {
		return res, fmt.Errorf("checkpoint must preserve value and have a P2A anchor")
	}
	ark, err := claimSpend(r.ArkPSBT, cpTx, 0)
	if err != nil {
		return res, fmt.Errorf("arkade transaction: %w", err)
	}
	tx := ark.UnsignedTx
	res.Txid = tx.TxID()
	if !bytes.Equal(cp.Inputs[0].TaprootLeafScript[0].Script, ark.Inputs[0].TaprootLeafScript[0].Script) {
		return res, fmt.Errorf("checkpoint and arkade transaction use different closures")
	}
	packet, err := arkade.FindEmulatorPacket(tx)
	if err != nil {
		return res, err
	}
	if len(packet) != 1 || packet[0].Vin != 0 {
		return res, fmt.Errorf("expected one Arkade Script entry at input 0")
	}
	script, err := arkade.ReadArkadeScript(ark, operator, packet[0])
	if err != nil {
		return res, err
	}
	if ledger {
		key := schnorr.SerializePubKey(script.PubKey())
		if err := r.verifyCredit(packet[0].Witness, key, cp, ark); err != nil {
			return res, err
		}
	}
	op := tx.TxIn[0].PreviousOutPoint
	prev := claimPrevouts{prevouts{op: cpTx.TxOut[0]}, parent, source}
	if r.DropParentPacket {
		// Fault injection after authenticating the real outpoint.
		prev.parent = nil
	}
	if err := script.Execute(tx, prev, 0); err != nil {
		return res, err
	}
	if ledger || r.RequireSignatures {
		if err := verifyClaimSignatures(cp); err != nil {
			return res, fmt.Errorf("checkpoint signatures: %w", err)
		}
		if err := verifyClaimSignatures(ark); err != nil {
			return res, fmt.Errorf("arkade transaction signatures: %w", err)
		}
		res.SignaturesVerified = true
	}
	res.Accepted = true
	return res, nil
}

func runClaim(ledger bool) {
	dec := json.NewDecoder(os.Stdin)
	dec.DisallowUnknownFields()
	enc := json.NewEncoder(os.Stdout)
	for {
		var r ledgerRequest
		var req any = &r.claimRequest
		if ledger {
			req = &r
		}
		if err := dec.Decode(req); err == io.EOF {
			return
		} else if err != nil {
			log.Fatal(err)
		}
		res, err := evaluateClaim(r, ledger)
		if err != nil {
			res.Reason = err.Error()
		}
		if err := enc.Encode(res); err != nil {
			log.Fatal(err)
		}
	}
}
