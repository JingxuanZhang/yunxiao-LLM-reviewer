<?php

namespace App\Pay;

class WithdrawService
{
    public function withdraw(string $orderNo, int $cents): bool
    {
        $res = Channel::transfer($orderNo, $cents);
        if ($res) {
            Account::deduct($orderNo, $cents);
        }
        return $res;
    }
}
